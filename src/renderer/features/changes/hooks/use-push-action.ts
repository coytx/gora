import { useCallback } from "react";
import { toast } from "sonner";
import { confirmDialog } from "../../../components/ui/confirm-dialog";
import { trpc } from "../../../lib/trpc";
import { translate } from "../../../lib/i18n";
import { showGitError } from "../../project-publish/show-git-error";

interface UsePushActionOptions {
	worktreePath?: string | null;
	hasUpstream?: boolean;
	/** The project behind the folder: a refusal offers its «GitHub проекта» window. */
	projectId?: string | null;
	/** The git service of the folder ("github.com"), for the wording. */
	remoteHost?: string | null;
	onSuccess?: () => void;
}

export function usePushAction({
	worktreePath,
	hasUpstream = true,
	projectId,
	remoteHost,
	onSuccess,
}: UsePushActionOptions) {
	const pushMutation = trpc.changes.push.useMutation({
		onSuccess: () => {
			onSuccess?.();
		},
	});

	const push = useCallback(async () => {
		if (!worktreePath) {
			toast.error(translate("shell.changes.noWorktreePath"));
			return;
		}
		const input = { worktreePath, setUpstream: !hasUpstream };
		try {
			await pushMutation.mutateAsync(input);
		} catch (error) {
			const failure = error as { message: string; data?: { code?: string } | null };
			if (failure.data?.code !== "PRECONDITION_FAILED") {
				showGitError(failure.message, { projectId, remoteHost });
				return;
			}
			// A key in a version the service does not have yet: named, and sent only on an explicit yes.
			const ok = await confirmDialog({
				title: translate("publish.keys.title"),
				description: `${failure.message}. ${translate("publish.keys.description")}`,
				confirmText: translate("publish.keys.confirm"),
				destructive: true,
			});
			if (!ok) return;
			try {
				await pushMutation.mutateAsync({ ...input, allowSecrets: true });
			} catch (again) {
				showGitError((again as Error).message, { projectId, remoteHost });
			}
		}
	}, [worktreePath, hasUpstream, projectId, remoteHost, pushMutation]);

	return { push, isPending: pushMutation.isPending };
}
