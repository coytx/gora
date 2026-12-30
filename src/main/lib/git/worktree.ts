import { provisionNodeModules } from "../project-workspace/node-modules";
import { untrackedDiff as nativeUntrackedDiff } from "../native/jobs";
import { execFile } from "node:child_process";
import { isGitAvailable, isGitMissingError } from "./git-available";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { devNull, homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import simpleGit from "simple-git";
import {
	adjectives,
	animals,
	uniqueNamesGenerator,
} from "unique-names-generator";
import { createGit, GIT_TIMEOUTS, withGitLock } from "./git-factory";
import { checkGitLfsAvailable, getShellEnvironment } from "./shell-env";
import { executeWorktreeSetup } from "./worktree-config";
import type { WorktreeSetupResult } from "./worktree-config";
import { generateWorktreeFolderName } from "./worktree-naming";

const execFileAsync = promisify(execFile);

/**
 * Error thrown by execFile when the command fails.
 * `code` can be a number (exit code) or string (spawn error like "ENOENT").
 */
interface ExecFileException extends Error {
	code?: number | string;
	killed?: boolean;
	signal?: NodeJS.Signals;
	cmd?: string;
	stdout?: string;
	stderr?: string;
}

function isExecFileException(error: unknown): error is ExecFileException {
	return (
		error instanceof Error &&
		("code" in error || "signal" in error || "killed" in error)
	);
}

async function getGitEnv(): Promise<Record<string, string>> {
	const shellEnv = await getShellEnvironment();
	const result: Record<string, string> = {};

	for (const [key, value] of Object.entries(process.env)) {
		if (typeof value === "string") {
			result[key] = value;
		}
	}

	const pathKey = process.platform === "win32" ? "Path" : "PATH";
	if (shellEnv[pathKey]) {
		result[pathKey] = shellEnv[pathKey];
	}

	return result;
}

async function repoUsesLfs(repoPath: string): Promise<boolean> {
	try {
		const lfsDir = join(repoPath, ".git", "lfs");
		const stats = await stat(lfsDir);
		if (stats.isDirectory()) {
			return true;
		}
	} catch (error) {
		if (!isEnoent(error)) {
			console.warn(`[git] Could not check .git/lfs directory: ${error}`);
		}
	}

	const attributeFiles = [
		join(repoPath, ".gitattributes"),
		join(repoPath, ".git", "info", "attributes"),
		join(repoPath, ".lfsconfig"),
	];

	for (const filePath of attributeFiles) {
		try {
			const content = await readFile(filePath, "utf-8");
			if (content.includes("filter=lfs") || content.includes("[lfs]")) {
				return true;
			}
		} catch (error) {
			if (!isEnoent(error)) {
				console.warn(`[git] Could not read ${filePath}: ${error}`);
			}
		}
	}

	try {
		const git = simpleGit(repoPath);
		const lsFiles = await git.raw(["ls-files"]);
		const sampleFiles = lsFiles.split("\n").filter(Boolean).slice(0, 20);

		if (sampleFiles.length > 0) {
			const checkAttr = await git.raw([
				"check-attr",
				"filter",
				"--",
				...sampleFiles,
			]);
			if (checkAttr.includes("filter: lfs")) {
				return true;
			}
		}
	} catch {}

	return false;
}

function isEnoent(error: unknown): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		(error as NodeJS.ErrnoException).code === "ENOENT"
	);
}

export function generateBranchName(): string {
	const name = uniqueNamesGenerator({
		dictionaries: [adjectives, animals],
		separator: "-",
		length: 2,
		style: "lowerCase",
	});
	const suffix = randomBytes(3).toString("hex");

	return `${name}-${suffix}`;
}

export async function createWorktree(
	mainRepoPath: string,
	branch: string,
	worktreePath: string,
	startPoint = "origin/main",
): Promise<void> {
	const usesLfs = await repoUsesLfs(mainRepoPath);

	try {
		const parentDir = join(worktreePath, "..");
		await mkdir(parentDir, { recursive: true });

		const env = await getGitEnv();

		if (usesLfs) {
			const lfsAvailable = await checkGitLfsAvailable(env);
			if (!lfsAvailable) {
				throw new Error(
					`This repository uses Git LFS, but git-lfs was not found. ` +
						`Please install git-lfs (e.g., 'brew install git-lfs') and run 'git lfs install'.`,
				);
			}
		}

		// Resolve startPoint to commit hash to avoid Windows escaping issues with ^{commit}
		const git = simpleGit(mainRepoPath);
		let commitHash: string;
		try {
			commitHash = (await git.revparse([`${startPoint}^{commit}`])).trim();
		} catch {
			// Fallback to local branch if origin/branch doesn't exist
			const localBranch = startPoint.replace(/^origin\//, "");
			try {
				commitHash = (await git.revparse([`${localBranch}^{commit}`])).trim();
			} catch {
				commitHash = (await git.revparse([startPoint])).trim();
			}
		}

		// A write on the main repository: the per-worktree lock serialises it with
		// every other git write there (the shell env carries git-lfs for the checkout).
		await withGitLock(mainRepoPath, () =>
			createGit(mainRepoPath, GIT_TIMEOUTS.NETWORK)
				.env(env)
				.raw(["worktree", "add", worktreePath, "-b", branch, commitHash]),
		);

	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		const lowerError = errorMessage.toLowerCase();

		const isLockError =
			lowerError.includes("could not lock") ||
			lowerError.includes("unable to lock") ||
			(lowerError.includes(".lock") && lowerError.includes("file exists"));

		if (isLockError) {
			console.error(
				`Git lock file error during worktree creation: ${errorMessage}`,
			);
			throw new Error(
				`Failed to create worktree: The git repository is locked by another process. ` +
					`This usually happens when another git operation is in progress, or a previous operation crashed. ` +
					`Please wait for the other operation to complete, or manually remove the lock file ` +
					`(e.g., .git/config.lock or .git/index.lock) if you're sure no git operations are running.`,
			);
		}

		const isLfsError =
			lowerError.includes("git-lfs") ||
			lowerError.includes("filter-process") ||
			lowerError.includes("smudge filter") ||
			(lowerError.includes("lfs") && lowerError.includes("not")) ||
			(lowerError.includes("lfs") && usesLfs);

		if (isLfsError) {
			console.error(`Git LFS error during worktree creation: ${errorMessage}`);
			throw new Error(
				`Failed to create worktree: This repository uses Git LFS, but git-lfs was not found or failed. ` +
					`Please install git-lfs (e.g., 'brew install git-lfs') and run 'git lfs install'.`,
			);
		}

		console.error(`Failed to create worktree: ${errorMessage}`);
		throw new Error(`Failed to create worktree: ${errorMessage} (branch "${branch}")`);
	}
}

export async function removeWorktree(
	mainRepoPath: string,
	worktreePath: string,
): Promise<{ success: boolean; error?: string }> {
	try {
		const env = await getGitEnv();

		await withGitLock(mainRepoPath, () =>
			createGit(mainRepoPath, 60_000).env(env).raw(["worktree", "remove", worktreePath, "--force"]),
		);

		return { success: true };
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		console.error(`Failed to remove worktree: ${errorMessage}`);
		return { success: false, error: errorMessage };
	}
}

export async function worktreeExists(
	mainRepoPath: string,
	worktreePath: string,
): Promise<boolean> {
	try {
		const git = simpleGit(mainRepoPath);
		const worktrees = await git.raw(["worktree", "list", "--porcelain"]);

		const lines = worktrees.split("\n");
		const worktreePrefix = `worktree ${worktreePath}`;
		return lines.some((line) => line.trim() === worktreePrefix);
	} catch (error) {
		console.error(`Failed to check worktree existence: ${error}`);
		throw error;
	}
}

export async function hasOriginRemote(mainRepoPath: string): Promise<boolean> {
	try {
		const git = simpleGit(mainRepoPath);
		const remotes = await git.getRemotes();
		return remotes.some((r) => r.name === "origin");
	} catch {
		return false;
	}
}

export async function getDefaultBranch(mainRepoPath: string): Promise<string> {
	const git = simpleGit(mainRepoPath);

	// First check if we have an origin remote
	const hasRemote = await hasOriginRemote(mainRepoPath);

	if (hasRemote) {
		// Try to get the default branch from origin/HEAD
		try {
			const headRef = await git.raw([
				"symbolic-ref",
				"refs/remotes/origin/HEAD",
			]);
			const match = headRef.trim().match(/refs\/remotes\/origin\/(.+)/);
			if (match) return match[1];
		} catch {}

		// Check remote branches for common default branch names
		try {
			const branches = await git.branch(["-r"]);
			const remoteBranches = branches.all.map((b) => b.replace("origin/", ""));

			for (const candidate of ["main", "master", "develop", "trunk"]) {
				if (remoteBranches.includes(candidate)) {
					return candidate;
				}
			}
		} catch {}

		// Try ls-remote as last resort for remote repos
		try {
			const result = await git.raw(["ls-remote", "--symref", "origin", "HEAD"]);
			const symrefMatch = result.match(/ref:\s+refs\/heads\/(.+?)\tHEAD/);
			if (symrefMatch) {
				return symrefMatch[1];
			}
		} catch {}
	} else {
		// No remote - use the current local branch or check for common branch names
		try {
			const currentBranch = await getCurrentBranch(mainRepoPath);
			if (currentBranch) {
				return currentBranch;
			}
		} catch {}

		// Fallback: check for common default branch names locally
		try {
			const localBranches = await git.branchLocal();
			for (const candidate of ["main", "master", "develop", "trunk"]) {
				if (localBranches.all.includes(candidate)) {
					return candidate;
				}
			}
			// If we have any local branches, use the first one
			if (localBranches.all.length > 0) {
				return localBranches.all[0];
			}
		} catch {}
	}

	return "main";
}

export async function hasUncommittedChanges(
	worktreePath: string,
): Promise<boolean> {
	const git = simpleGit(worktreePath);
	const status = await git.status();
	return !status.isClean();
}

export type BranchExistsResult =
	| { status: "exists" }
	| { status: "not_found" }
	| { status: "error"; message: string };

/**
 * Git exit codes for ls-remote --exit-code:
 * - 0: Refs found (branch exists)
 * - 2: No matching refs (branch doesn't exist)
 * - 128: Fatal error (auth, network, invalid repo, etc.)
 */
const GIT_EXIT_CODES = {
	SUCCESS: 0,
	NO_MATCHING_REFS: 2,
	FATAL_ERROR: 128,
} as const;

/**
 * Patterns for categorizing git fatal errors (exit code 128).
 * These are checked against lowercase error messages/stderr.
 */
const GIT_ERROR_PATTERNS = {
	network: [
		"could not resolve host",
		"unable to access",
		"connection refused",
		"network is unreachable",
		"timed out",
		"ssl",
		"could not read from remote",
	],
	auth: [
		"authentication",
		"permission denied",
		"403",
		"401",
		// SSH-specific auth failures
		"permission denied (publickey)",
		"host key verification failed",
	],
	remoteNotConfigured: [
		"does not appear to be a git repository",
		"no such remote",
		"repository not found",
		"remote origin not found",
	],
} as const;

function categorizeGitError(errorMessage: string): BranchExistsResult {
	const lowerMessage = errorMessage.toLowerCase();

	if (GIT_ERROR_PATTERNS.network.some((p) => lowerMessage.includes(p))) {
		return {
			status: "error",
			message: "Cannot connect to remote. Check your network connection.",
		};
	}

	if (GIT_ERROR_PATTERNS.auth.some((p) => lowerMessage.includes(p))) {
		return {
			status: "error",
			message: "Authentication failed. Check your Git credentials.",
		};
	}

	if (
		GIT_ERROR_PATTERNS.remoteNotConfigured.some((p) => lowerMessage.includes(p))
	) {
		return {
			status: "error",
			message:
				"Remote 'origin' is not configured or the repository was not found.",
		};
	}

	return {
		status: "error",
		message: `Failed to verify branch: ${errorMessage}`,
	};
}

export async function branchExistsOnRemote(
	worktreePath: string,
	branchName: string,
): Promise<BranchExistsResult> {
	const env = await getGitEnv();

	try {
		// Use execFileAsync directly to get reliable exit codes
		// simple-git doesn't expose exit codes in a predictable way
		await execFileAsync(
			"git",
			[
				"-C",
				worktreePath,
				"ls-remote",
				"--exit-code",
				"--heads",
				"origin",
				branchName,
			],
			{ env, timeout: 30_000 },
		);
		// Exit code 0 = branch exists (--exit-code flag ensures this)
		return { status: "exists" };
	} catch (error) {
		// Use type guard to safely access ExecFileException properties
		if (!isExecFileException(error)) {
			return {
				status: "error",
				message: `Unexpected error: ${error instanceof Error ? error.message : String(error)}`,
			};
		}

		// Handle spawn/system errors first (code is a string like "ENOENT")
		if (typeof error.code === "string") {
			if (error.code === "ENOENT") {
				return {
					status: "error",
					message: "Git is not installed or not found in PATH.",
				};
			}
			if (error.code === "ETIMEDOUT") {
				return {
					status: "error",
					message: "Git command timed out. Check your network connection.",
				};
			}
			// Other system errors
			return {
				status: "error",
				message: `System error: ${error.code}`,
			};
		}

		// Handle killed/timed out processes (timeout option triggers this)
		if (error.killed || error.signal) {
			return {
				status: "error",
				message: "Git command timed out. Check your network connection.",
			};
		}

		// Now code is numeric - it's a git exit code
		if (error.code === GIT_EXIT_CODES.NO_MATCHING_REFS) {
			return { status: "not_found" };
		}

		// For fatal errors (128) or other codes, categorize using stderr (preferred) or message
		// stderr contains the actual git error; message may include wrapper text
		const errorText = error.stderr || error.message || "";
		return categorizeGitError(errorText);
	}
}

/**
 * Detect which branch a worktree was likely based off of.
 * Uses merge-base to find the closest common ancestor with candidate base branches.
 */
export async function detectBaseBranch(
	worktreePath: string,
	currentBranch: string,
	defaultBranch: string,
): Promise<string | null> {
	const git = simpleGit(worktreePath);

	// Candidate base branches to check, in priority order
	const candidates = [
		defaultBranch,
		"main",
		"master",
		"develop",
		"development",
	].filter((b, i, arr) => arr.indexOf(b) === i); // dedupe

	let bestCandidate: string | null = null;
	let bestAheadCount = Number.POSITIVE_INFINITY;

	for (const candidate of candidates) {
		// Skip if this is the current branch
		if (candidate === currentBranch) continue;

		try {
			// Check if the remote branch exists
			const remoteBranch = `origin/${candidate}`;
			await git.raw(["rev-parse", "--verify", remoteBranch]);

			// Count how many commits the current branch is ahead of the merge-base
			// The branch with the fewest commits "ahead" is likely the base
			const mergeBase = await git.raw(["merge-base", "HEAD", remoteBranch]);
			const aheadCount = await git.raw([
				"rev-list",
				"--count",
				`${mergeBase.trim()}..HEAD`,
			]);

			const count = Number.parseInt(aheadCount.trim(), 10);
			if (count < bestAheadCount) {
				bestAheadCount = count;
				bestCandidate = candidate;
			}
		} catch {}
	}

	return bestCandidate;
}

/**
 * Gets the current branch name (HEAD)
 * @param repoPath - Path to the repository
 * @returns The current branch name, or null if in detached HEAD state
 */
export async function getCurrentBranch(
	repoPath: string,
): Promise<string | null> {
	const git = simpleGit(repoPath);
	try {
		const branch = await git.revparse(["--abbrev-ref", "HEAD"]);
		const trimmed = branch.trim();
		// "HEAD" means detached HEAD state
		return trimmed === "HEAD" ? null : trimmed;
	} catch {
		return null;
	}
}

/**
 * Result of pre-checkout safety checks
 */
export interface CheckoutSafetyResult {
	safe: boolean;
	error?: string;
	hasUncommittedChanges?: boolean;
	hasUntrackedFiles?: boolean;
}

/**
 * Checks if a git ref exists locally (without network access).
 * Uses --verify --quiet to only check exit code without output.
 * @param repoPath - Path to the repository
 * @param ref - The ref to check (e.g., "main", "origin/main")
 * @returns true if the ref exists locally, false otherwise
 */
export async function refExistsLocally(
	repoPath: string,
	ref: string,
): Promise<boolean> {
	const git = simpleGit(repoPath);
	try {
		// Use --verify --quiet to check if ref exists without output
		// Append ^{commit} to ensure it resolves to a commit-ish
		await git.raw(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

export interface WorktreeResult {
	success: boolean;
	/** "git-not-found": the git executable is missing (the caller shows a clear message and works in the project folder). */
	code?: "git-not-found";
	worktreePath?: string;
	branch?: string;
	baseBranch?: string;
	error?: string;
}

export interface CreateWorktreeForChatOptions {
	/** Use this branch name instead of a generated one. */
	branchName?: string;
	onSetupComplete?: (result: WorktreeSetupResult) => void;
}

/**
 * Create a git worktree for a chat (wrapper for chats.ts)
 * @param projectPath - Path to the main repository
 * @param projectSlug - Sanitized project name for worktree directory
 * @param chatId - Chat ID (used for logging)
 * @param selectedBaseBranch - Optional branch to base the worktree off (defaults to auto-detected default branch)
 */
export async function createWorktreeForChat(
	projectPath: string,
	projectSlug: string,
	chatId: string,
	selectedBaseBranch?: string,
	branchType?: "local" | "remote",
	options?: CreateWorktreeForChatOptions,
): Promise<WorktreeResult> {
	// Preflight: with no Git installed every call below dies with a raw `spawn git ENOENT`.
	if (!(await isGitAvailable())) {
		return { success: false, code: "git-not-found", error: "git-not-found" };
	}
	try {
		const git = simpleGit(projectPath);
		const isRepo = await git.checkIsRepo();

		if (!isRepo) {
			return { success: true, worktreePath: projectPath };
		}

		// Use provided base branch or auto-detect
		const baseBranch = selectedBaseBranch || await getDefaultBranch(projectPath);

		const branch = options?.branchName || generateBranchName();
		const worktreesDir = join(homedir(), ".gora", "worktrees");
		const projectWorktreeDir = join(worktreesDir, projectSlug);
		const folderName = generateWorktreeFolderName(projectWorktreeDir);
		const worktreePath = join(projectWorktreeDir, folderName);

		// Determine startPoint based on branch type
		// For local branches, use the local ref directly
		// For remote branches or when type is not specified, use origin/{branch}
		const startPoint = branchType === "local" ? baseBranch : `origin/${baseBranch}`;

		await createWorktree(projectPath, branch, worktreePath, startPoint);

		// Run worktree setup commands in BACKGROUND (don't block chat creation)
		// This allows the user to start chatting immediately while deps install
		// node_modules first (a copy, not the symlink bundlers reject), then the project's own setup commands
		provisionNodeModules(worktreePath, projectPath)
			.catch((error) => console.warn("[worktree] node_modules copy failed:", error instanceof Error ? error.message : error))
			.then(() => executeWorktreeSetup(worktreePath, projectPath))
			.then((setupResult) => {
				options?.onSetupComplete?.(setupResult);
				if (!setupResult.success) {
					console.warn(`[worktree] Setup completed with errors: ${setupResult.errors.join(", ")}`);
				} else {
					console.log(`[worktree] Setup completed successfully for ${chatId}`);
				}
			})
			.catch((setupError) => {
				const errorMsg = setupError instanceof Error ? setupError.message : String(setupError);
				options?.onSetupComplete?.({
					success: false,
					commandsRun: 0,
					output: [`[error] ${errorMsg}`],
					errors: [errorMsg],
				});
				console.warn(`[worktree] Setup failed: ${errorMsg}`);
			});

		return { success: true, worktreePath, branch, baseBranch };
	} catch (error) {
		if (isGitMissingError(error)) return { success: false, code: "git-not-found", error: "git-not-found" };
		return {
			success: false,
			error: error instanceof Error ? error.message : "Unknown error",
		};
	}
}

/**
 * Get diff for a worktree compared to its base branch
 * @param worktreePath - Path to the worktree
 * @param baseBranch - The base branch to compare against (if not provided, uses default branch)
 */
export async function getWorktreeDiff(
	worktreePath: string,
	baseBranch?: string,
	options?: { onlyUncommitted?: boolean },
): Promise<{ success: boolean; diff?: string; error?: string }> {
	try {
		const git = simpleGit(worktreePath);
		const status = await git.status();
		const currentBranch = status.current;

		// Has uncommitted changes - diff against HEAD
		if (!status.isClean()) {
			const exclusionArgs = [
				":!*.lock",
				":!*-lock.*",
				":!package-lock.json",
				":!pnpm-lock.yaml",
				":!yarn.lock",
			];

			const workingDiff = await git.diff([
				"HEAD",
				"--no-color",
				"--",
				...exclusionArgs,
			]);

			const untrackedFiles = status.not_added.filter((file) => {
				if (file.endsWith(".lock")) return false;
				if (file.includes("-lock.")) return false;
				if (file.endsWith("package-lock.json")) return false;
				if (file.endsWith("pnpm-lock.yaml")) return false;
				if (file.endsWith("yarn.lock")) return false;
				return true;
			});

			const untrackedDiff = await nativeUntrackedDiff(worktreePath, status.not_added, async () => {
				// git diff --no-index only accepts 2 paths, so we need to diff each file separately
				// Also, git diff --no-index returns exit code 1 when files differ, which simple-git treats as error
				// So we use raw() to get the output regardless of exit code
				const untrackedDiffs: string[] = [];
				for (const file of untrackedFiles) {
					try {
						const fileDiff = await git.raw([
							"diff",
							"--no-color",
							"--no-index",
							devNull,
							file,
						]);
						if (fileDiff) {
							untrackedDiffs.push(fileDiff);
						}
					} catch (error: unknown) {
						// git diff --no-index returns exit code 1 when files differ
						// simple-git throws but includes the diff output in the error
						const gitError = error as { message?: string };
						if (gitError.message && gitError.message.includes("diff --git")) {
							// Extract the diff from the error message
							const diffStart = gitError.message.indexOf("diff --git");
							if (diffStart !== -1) {
								untrackedDiffs.push(gitError.message.substring(diffStart));
							}
						}
					}
				}
				return untrackedDiffs.join("\n");
			});

			const combinedDiff = [workingDiff, untrackedDiff]
				.filter(Boolean)
				.join("\n");

			return { success: true, diff: combinedDiff };
		}

		// All committed - if onlyUncommitted mode, return empty diff
		if (options?.onlyUncommitted) {
			return { success: true, diff: "" };
		}

		// All committed - diff against base branch
		const targetBranch = baseBranch || await getDefaultBranch(worktreePath);

		// Use origin if available, fallback to local branch
		const baseRef = await refExistsLocally(worktreePath, `origin/${targetBranch}`)
			? `origin/${targetBranch}`
			: targetBranch;

		try {
			const diff = await git.diff([
				`${baseRef}...HEAD`,
				"--no-color",
				"--",
				":!*.lock",
				":!*-lock.*",
				":!package-lock.json",
				":!pnpm-lock.yaml",
				":!yarn.lock",
			]);
			return { success: true, diff: diff || "" };
		} catch {
			return { success: true, diff: "" };
		}
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : "Unknown error",
		};
	}
}

/**
 * `git add .` and a commit when anything changed, under the worktree's lock;
 * answers whether a commit was made and the resulting HEAD.
 */
export async function stageAllAndCommit(
	worktreePath: string,
	message: string,
): Promise<{ committed: boolean; head: string }> {
	return withGitLock(worktreePath, async () => {
		const git = createGit(worktreePath);
		await git.add(["."]);
		const status = await git.status();
		const committed = !status.isClean();
		if (committed) await git.commit(message);
		return { committed, head: (await git.revparse("HEAD")).trim() };
	});
}

