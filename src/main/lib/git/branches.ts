import { eq } from "drizzle-orm";
import { getDatabase, chats } from "../db";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { publicProcedure, router } from "../trpc";
import { assertRegisteredWorktree } from "./security";
import { gitNetworkOrThrow } from "../project-publish/git";
import { createGit, withGitLock, withLockRetry } from "./git-factory";
import { isNotGitWorkspace } from "./git-utils";

/** Regex for valid branch names */
const BRANCH_NAME_REGEX = /^[a-zA-Z0-9._/-]+$/;
/** Invalid branch name patterns */
const INVALID_BRANCH_PATTERNS = [/^-/, /\.\./, /\.$/, /^\./, /@\{/, /\\/, /\s/];

export interface BranchList {
	current: string;
	local: Array<{ branch: string; lastCommitDate: number }>;
	remote: string[];
	defaultBranch: string;
	checkedOutBranches: Record<string, string>;
}

/**
 * Branches of a chat's folder. A chat that does not run in a git repository
 * has none: the answer is an empty list, not an error (every open chat asks,
 * so each non-git chat used to log an INTERNAL_SERVER_ERROR per view).
 */
export async function listBranches(worktreePath: string): Promise<BranchList> {
	let git: ReturnType<typeof createGit>;
	let refs: string;
	try {
		git = createGit(worktreePath);
		refs = await git.raw([
			"for-each-ref",
			"--sort=-committerdate",
			"--format=%(refname)%00%(committerdate:unix)%00%(HEAD)%00%(worktreepath)%00%(symref)",
			"refs/heads/",
			"refs/remotes/origin/",
		]);
	} catch (error) {
		if (!isNotGitWorkspace(error)) throw error;
		return { current: "", local: [], remote: [], defaultBranch: "main", checkedOutBranches: {} };
	}

	let current = "";
	let originHead = "";
	const local: BranchList["local"] = [];
	const remote: string[] = [];
	const checkedOutBranches: Record<string, string> = {};
	for (const line of refs.split("\n")) {
		if (!line) continue;
		const [ref, date, head, path, symref] = line.split("\0");
		if (ref === "refs/remotes/origin/HEAD") {
			originHead = symref.replace("refs/remotes/origin/", "");
		} else if (ref.startsWith("refs/remotes/origin/")) {
			remote.push(ref.slice("refs/remotes/origin/".length));
		} else {
			const branch = ref.slice("refs/heads/".length);
			local.push({ branch, lastCommitDate: Number.parseInt(date, 10) * 1000 });
			if (head === "*") current = branch;
			if (path && path !== worktreePath) checkedOutBranches[branch] = path;
		}
	}
	// No branch is marked on a detached HEAD (its commit is shown) or before the first commit (nothing is).
	if (!current) current = (await git.raw(["rev-parse", "--short", "HEAD"]).catch(() => "")).trim();

	const defaultBranch = originHead || (remote.includes("master") && !remote.includes("main") ? "master" : "main");
	return { current, local, remote: remote.sort(), defaultBranch, checkedOutBranches };
}

export const createBranchesRouter = () => {
	return router({
		getBranches: publicProcedure
			.input(z.object({ worktreePath: z.string() }))
			.query(async ({ input }): Promise<BranchList> => {
				assertRegisteredWorktree(input.worktreePath);
				return listBranches(input.worktreePath);
			}),

		createBranch: publicProcedure
			.input(
				z.object({
					projectPath: z.string(),
					branchName: z.string(),
					baseBranch: z.string(),
				}),
			)
			.mutation(async ({ input }): Promise<{ success: boolean; branchName: string }> => {
				assertRegisteredWorktree(input.projectPath);

				// Validate branch name
				if (!BRANCH_NAME_REGEX.test(input.branchName)) {
					throw new Error(
						"Branch name can only contain letters, numbers, dots, hyphens, underscores, and slashes"
					);
				}
				for (const pattern of INVALID_BRANCH_PATTERNS) {
					if (pattern.test(input.branchName)) {
						throw new Error(`Invalid branch name: '${input.branchName}'`);
					}
				}
				if (input.branchName.length > 250) {
					throw new Error("Branch name too long (max 250 characters)");
				}
				// The base is passed to `git branch` as a start point: never as an option.
				if (input.baseBranch.startsWith("-")) {
					throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid base branch" });
				}

				return withGitLock(input.projectPath, async () => {
					const git = createGit(input.projectPath);

					// Check if branch already exists
					const branchSummary = await git.branch(["-a"]);
					const allBranches = Object.keys(branchSummary.branches);

					if (allBranches.includes(input.branchName)) {
						throw new Error(`Branch '${input.branchName}' already exists`);
					}

					// Determine the start point (prefer remote, fallback to local)
					let startPoint = input.baseBranch;
					if (allBranches.includes(`remotes/origin/${input.baseBranch}`)) {
						startPoint = `origin/${input.baseBranch}`;
					}

					// Create the new branch (without switching to it)
					await withLockRetry(input.projectPath, () =>
						git.branch([input.branchName, startPoint])
					);

					return { success: true, branchName: input.branchName };
				});
			}),

		fetchRemote: publicProcedure
			.input(z.object({ worktreePath: z.string() }))
			.mutation(async ({ input }): Promise<{ success: boolean }> => {
				assertRegisteredWorktree(input.worktreePath);
				return withGitLock(input.worktreePath, async () => {
					await gitNetworkOrThrow(input.worktreePath, ["fetch", "--prune", "--all"]);
					return { success: true };
				});
			}),
	});
};
