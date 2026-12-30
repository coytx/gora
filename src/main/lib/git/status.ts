import type { ChangedFile, GitChangesStatus } from "../../../shared/changes-types";
import simpleGit from "simple-git";
import { z } from "zod";
import { publicProcedure, router } from "../trpc";
import { assertRegisteredWorktree, secureFs } from "./security";
import { applyNumstatToFiles } from "./utils/apply-numstat";
import {
	parseGitLog,
	parseDiffNumstat,
	parseGitStatus,
	parseNameStatus,
} from "./utils/parse-status";
import { gitCache } from "./cache";
import { isNotGitWorkspace } from "./git-utils";
import { createGit } from "./git-factory";
import { parseRemoteUrl } from "../../../shared/project-publish";

/** A commit id (abbreviated or full SHA-1/SHA-256): never a git option or a revision expression. */
const commitHashSchema = z
	.string()
	.refine((value) => /^[0-9a-fA-F]{4,64}$/.test(value), { message: "Invalid commit hash" });

/** What a folder that is not a git repository reports: nothing changed, `notARepo` set so panels can say so. */
export function emptyChangesStatus(defaultBranch = "main"): GitChangesStatus {
	return {
		branch: "",
		defaultBranch,
		againstBase: [],
		commits: [],
		staged: [],
		unstaged: [],
		untracked: [],
		ahead: 0,
		behind: 0,
		pushCount: 0,
		pullCount: 0,
		hasUpstream: false,
		notARepo: true,
	};
}

/**
 * The git status of a folder. A folder that is not a repository (an empty or
 * plain project folder) is not an error: it answers `emptyChangesStatus`.
 */
export async function readChangesStatus(
	worktreePath: string,
	defaultBranch = "main",
): Promise<GitChangesStatus> {
	const git = simpleGit(worktreePath);
	let status: Awaited<ReturnType<typeof git.status>>;
	try {
		status = await git.status();
	} catch (error) {
		if (isNotGitWorkspace(error)) return emptyChangesStatus(defaultBranch);
		throw error;
	}
	const parsed = parseGitStatus(status);

	// Run independent git operations in parallel (VS Code style)
	const [branchComparison, trackingStatus, remoteUrl] = await Promise.all([
		getBranchComparison(git, defaultBranch),
		getTrackingBranchStatus(git),
		git.raw(["config", "--get", "remote.origin.url"]).catch(() => ""),
	]);

	// Run numstat operations in parallel
	await Promise.all([
		applyNumstatToFiles(git, parsed.staged, ["diff", "--cached", "--numstat"]),
		applyNumstatToFiles(git, parsed.unstaged, ["diff", "--numstat"]),
		applyUntrackedLineCount(worktreePath, parsed.untracked),
	]);

	return {
		branch: parsed.branch,
		defaultBranch,
		againstBase: branchComparison.againstBase,
		commits: branchComparison.commits,
		staged: parsed.staged,
		unstaged: parsed.unstaged,
		untracked: parsed.untracked,
		ahead: branchComparison.ahead,
		behind: branchComparison.behind,
		pushCount: trackingStatus.pushCount,
		pullCount: trackingStatus.pullCount,
		hasUpstream: trackingStatus.hasUpstream,
		remoteHost: parseRemoteUrl(remoteUrl)?.host ?? null,
	};
}

export interface HistoryCommit {
	hash: string;
	shortHash: string;
	message: string;
	author: string;
	email: string;
	date: Date;
	tags: string[];
}

/** The latest commits of a folder; none for a folder that is not a repository. */
export async function listHistory(worktreePath: string, limit = 50): Promise<HistoryCommit[]> {
	let logOutput: string;
	try {
		logOutput = await createGit(worktreePath).raw([
			"log",
			`-${limit}`,
			"--format=%H|%h|%s|%an|%ae|%aI|%D",
		]);
	} catch (error) {
		if (isNotGitWorkspace(error)) return [];
		throw error;
	}
	if (!logOutput.trim()) return [];
	return logOutput
		.trim()
		.split("\n")
		.map((line) => {
			const [hash, shortHash, message, author, email, dateStr, refs] = line.split("|");
			// Extract tags from ref names (format: "HEAD -> main, tag: v1.0.0, origin/main")
			const tags = (refs || "")
				.split(",")
				.map((r) => r.trim())
				.filter((r) => r.startsWith("tag: "))
				.map((r) => r.replace("tag: ", ""));
			return {
				hash: hash || "",
				shortHash: shortHash || "",
				message: message || "",
				author: author || "",
				email: email || "",
				date: new Date(dateStr || ""),
				tags,
			};
		});
}

export const createStatusRouter = () => {
	return router({
		getStatus: publicProcedure
			.input(
				z.object({
					worktreePath: z.string(),
					defaultBranch: z.string().optional(),
				}),
			)
			.query(async ({ input }): Promise<GitChangesStatus> => {
				assertRegisteredWorktree(input.worktreePath);

				// Check cache first
				const cached = gitCache.getStatus<GitChangesStatus>(input.worktreePath);
				if (cached) {
					console.log("[getStatus] Cache hit for:", input.worktreePath);
					return cached;
				}

				console.log("[getStatus] Cache miss, fetching:", input.worktreePath);
				const result = await readChangesStatus(input.worktreePath, input.defaultBranch || "main");
				// A folder without a repository may become one: do not remember the empty answer.
				if (!result.notARepo) gitCache.setStatus(input.worktreePath, result);
				return result;
			}),

		getCommitFiles: publicProcedure
			.input(
				z.object({
					worktreePath: z.string(),
					commitHash: commitHashSchema,
				}),
			)
			.query(async ({ input }): Promise<ChangedFile[]> => {
				try {
					assertRegisteredWorktree(input.worktreePath);
					return await listCommitFiles(input.worktreePath, input.commitHash);
				} catch (error) {
					if (isNotGitWorkspace(error)) return [];
					console.error("[getCommitFiles] ERROR:", {
						error: error instanceof Error ? error.message : String(error),
						worktreePath: input.worktreePath,
						commitHash: input.commitHash,
					});
					throw error;
				}
			}),

		/** Check if worktree is registered in database */
		isWorktreeRegistered: publicProcedure
			.input(
				z.object({
					worktreePath: z.string(),
				}),
			)
			.query(async ({ input }): Promise<boolean> => {
				try {
					assertRegisteredWorktree(input.worktreePath);
					return true;
				} catch (error) {
					return false;
				}
			}),

		/** Get the unified diff for a specific file in a commit */
		getCommitFileDiff: publicProcedure
			.input(
				z.object({
					worktreePath: z.string(),
					commitHash: commitHashSchema,
					filePath: z.string(),
				}),
			)
			.query(async ({ input }): Promise<string> => {
				assertRegisteredWorktree(input.worktreePath);

				const git = simpleGit(input.worktreePath);

				// Get diff for specific file comparing commit to its parent
				try {
					return await git.raw([
						"diff",
						"--end-of-options",
						`${input.commitHash}^`,
						input.commitHash,
						"--",
						input.filePath,
					]);
				} catch (error) {
					if (isNotGitWorkspace(error)) return "";
					throw error;
				}
			}),
	});
};

/**
 * The files a commit changed, with line counts. `git diff-tree <commit>`
 * prints nothing for a merge commit (it has no diff of its own), and task
 * branches land in the project branch as merge commits, so a merge is
 * compared with its first parent: what the merge brought into the branch.
 * `getCommitFileDiff` already shows each file against that same parent.
 */
export async function listCommitFiles(
	worktreePath: string,
	commitHash: string,
): Promise<ChangedFile[]> {
	const git = simpleGit(worktreePath);
	// "<commit> <parent>..." of that one commit.
	const parents = (await git.raw(["rev-list", "--parents", "-n", "1", commitHash]))
		.trim()
		.split(/\s+/)
		.slice(1);
	const range = parents.length > 1 ? [`${commitHash}^1`, commitHash] : [commitHash];

	const nameStatus = await git.raw([
		"diff-tree",
		"--no-commit-id",
		"--name-status",
		"-r",
		"--end-of-options",
		...range,
	]);
	const files = parseNameStatus(nameStatus);
	await applyNumstatToFiles(git, files, [
		"diff-tree",
		"--no-commit-id",
		"--numstat",
		"-r",
		"--end-of-options",
		...range,
	]);
	return files;
}

interface BranchComparison {
	commits: GitChangesStatus["commits"];
	againstBase: ChangedFile[];
	ahead: number;
	behind: number;
}

/** Everything here follows from the two commit ids, so it is read again only when one of them moves. */
const comparisons = new Map<string, BranchComparison>();

async function getBranchComparison(
	git: ReturnType<typeof simpleGit>,
	defaultBranch: string,
): Promise<BranchComparison> {
	try {
		const [base, head] = (
			await git.raw(["rev-parse", `origin/${defaultBranch}^{commit}`, "HEAD^{commit}"])
		).trim().split("\n");
		const key = `${base} ${head}`;
		const hit = comparisons.get(key);
		if (hit) return hit;

		const [tracking, logOutput] = await Promise.all([
			git.raw(["rev-list", "--left-right", "--count", `${base}...${head}`]),
			git.raw(["log", `${base}..${head}`, "--format=%H|%h|%s|%b|%an|%aI"]),
		]);
		const [behindStr, aheadStr] = tracking.trim().split(/\s+/);
		const behind = Number.parseInt(behindStr || "0", 10);
		const ahead = Number.parseInt(aheadStr || "0", 10);

		let againstBase: ChangedFile[] = [];
		if (ahead > 0) {
			const [nameStatus, numstat] = await Promise.all([
				git.raw(["diff", "--name-status", `${base}...${head}`]),
				git.raw(["diff", "--numstat", `${base}...${head}`]),
			]);
			againstBase = parseNameStatus(nameStatus);
			const stats = parseDiffNumstat(numstat);
			for (const file of againstBase) Object.assign(file, stats.get(file.path));
		}

		const result = { commits: parseGitLog(logOutput), againstBase, ahead, behind };
		if (comparisons.size >= 50) comparisons.clear();
		comparisons.set(key, result);
		return result;
	} catch {
		return { commits: [], againstBase: [], ahead: 0, behind: 0 };
	}
}

/** Max file size for line counting (1 MiB) - skip larger files to avoid OOM */
const MAX_LINE_COUNT_SIZE = 1 * 1024 * 1024;

/** Line counts of untracked files, so an unchanged file is not read again on every status. */
const lineCounts = new Map<string, { stamp: string; lines: number }>();

async function applyUntrackedLineCount(
	worktreePath: string,
	untracked: ChangedFile[],
): Promise<void> {
	for (const file of untracked) {
		try {
			const stats = await secureFs.stat(worktreePath, file.path);
			if (stats.size > MAX_LINE_COUNT_SIZE) continue;

			const key = `${worktreePath}\0${file.path}`;
			const stamp = `${stats.mtimeMs}:${stats.size}`;
			let known = lineCounts.get(key);
			if (known?.stamp !== stamp) {
				const content = await secureFs.readFile(worktreePath, file.path);
				known = { stamp, lines: content.split("\n").length };
				if (lineCounts.size >= 5_000) lineCounts.clear();
				lineCounts.set(key, known);
			}
			file.additions = known.lines;
			file.deletions = 0;
		} catch {
			// Skip files that fail validation or reading
		}
	}
}

interface TrackingStatus {
	pushCount: number;
	pullCount: number;
	hasUpstream: boolean;
}

async function getTrackingBranchStatus(
	git: ReturnType<typeof simpleGit>,
): Promise<TrackingStatus> {
	try {
		// Single git call - rev-list will fail if no upstream exists
		// This is faster than checking upstream first, then counting
		const tracking = await git.raw([
			"rev-list",
			"--left-right",
			"--count",
			"@{upstream}...HEAD",
		]);
		const [pullStr, pushStr] = tracking.trim().split(/\s+/);
		return {
			pushCount: Number.parseInt(pushStr || "0", 10),
			pullCount: Number.parseInt(pullStr || "0", 10),
			hasUpstream: true,
		};
	} catch {
		// No upstream branch configured
		return { pushCount: 0, pullCount: 0, hasUpstream: false };
	}
}
