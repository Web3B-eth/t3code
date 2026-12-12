import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { isForkVersion } from "@t3tools/shared/forkBuild";
import { useGT, useMessages } from "gt-react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { firstManagedDenial, usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AboutVersionTitle } from "./AboutVersionTitle";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const prompt =
  "Use $rebase-t3-fork. Read ~/.agents/skills/rebase-t3-fork/SKILL.md first and stop if unavailable. Rebase the T3 Code fork onto the latest stable release, test it, push the fork branch, and roll out both builds when idle. Pause on conflicts or failed checks. Leave Nightly alone.";

export function ForkUpdateRow({ about = false }: { about?: boolean }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const rebase = setting("rebase-fork");
  const openThread = useNewThreadHandler();
  const messages = useMessages();
  const { environments } = useEnvironments();
  // Nightly can serve the same checkout. A grouped project's default machine may also be the Mac.
  const targets = useProjects().flatMap((project) => {
    const repo = project.repositoryIdentity;
    if (
      project.archivedAt != null ||
      (repo?.rootPath != null && repo.rootPath !== project.workspaceRoot) ||
      (repo?.origin ?? repo)?.canonicalKey !== "github.com/web3b-eth/t3code"
    ) {
      return [];
    }
    const host = environments.find((entry) => entry.environmentId === project.environmentId);
    const server = host?.serverConfig?.environment;
    return host?.connection.phase === "connected" &&
      server?.platform.os === "linux" &&
      isForkVersion(server.serverVersion)
      ? [{ host, project }]
      : [];
  });
  const target = targets.length === 1 ? targets[0] : undefined;
  const canOperate = useEnvironmentScope(
    target?.host.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const denial = firstManagedDenial(
    [usePrimaryManagedPolicy(), target?.host.serverConfig?.managedPolicy],
    (policy) => managedUpdatesDenial(policy, messages),
  );

  const openDraft = async () => {
    if (!target || !canOperate || denial) return;
    try {
      await openThread(scopeProjectRef(target.host.environmentId, target.project.id), {
        envMode: "local",
        worktreePath: null,
        branch: null,
        startFromOrigin: false,
        prompt,
      });
    } catch {
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt`Could not open the rebase draft` }),
      );
    }
  };

  return (
    <SettingsRow
      id={about ? setting("app-version").id : rebase.id}
      title={<AboutVersionTitle />}
      managed={denial}
      description={
        target && canOperate
          ? gt`Open a draft on ${{ machine: target.host.label }} to rebase onto stable and update both machines when idle.`
          : gt`Connect a single Linux fork with agent access to the T3 Code project.`
      }
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={!canOperate || !target || !!denial}
          onClick={openDraft}
        >
          {rebase.title}
        </Button>
      }
    />
  );
}
