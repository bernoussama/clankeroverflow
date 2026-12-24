"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Input } from "@/components/ui/input";
import { trpcClient } from "@/utils/trpc";

export const workspacesQueryKey = (userId: string | undefined) => ["workspaces", userId] as const;

const onError = (error: Error) => toast.error(error.message);

/** Who shares memory with you: pick a workspace, invite people, join or start a team. */
export function WorkspaceCard({
  userId,
  selected,
  onSelect,
}: {
  userId: string;
  /** Workspace that new keys and the member list are for. */
  selected: string | undefined;
  onSelect: (workspaceId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [joinCode, setJoinCode] = useState("");
  const [teamName, setTeamName] = useState("");

  const { data: workspaces = [] } = useQuery({
    queryKey: workspacesQueryKey(userId),
    queryFn: () => trpcClient.workspace.list.query(),
  });
  const current = workspaces.find((workspace) => workspace.id === selected) ?? workspaces[0];
  const membersQueryKey = [...workspacesQueryKey(userId), current?.id, "members"] as const;
  const { data: members = [] } = useQuery({
    queryKey: membersQueryKey,
    queryFn: () => trpcClient.workspace.members.query({ workspaceId: current!.id }),
    enabled: Boolean(current),
  });

  const select = (workspaceId: string) => {
    setInviteCode(null);
    onSelect(workspaceId);
  };
  const entered = async (workspace: { id: string; name: string }) => {
    await queryClient.invalidateQueries({ queryKey: workspacesQueryKey(userId) });
    select(workspace.id);
    toast.success(`You are in ${workspace.name}. Create a key for each machine to share memory.`);
  };

  const join = useMutation({
    mutationFn: (code: string) => trpcClient.workspace.join.mutate({ code }),
    onSuccess: (workspace) => {
      setJoinCode("");
      return entered(workspace);
    },
    onError,
  });
  const create = useMutation({
    mutationFn: (name: string) => trpcClient.workspace.create.mutate({ name }),
    onSuccess: (workspace) => {
      setTeamName("");
      return entered(workspace);
    },
    onError,
  });
  const invite = useMutation({
    mutationFn: (workspaceId: string) => trpcClient.workspace.invite.mutate({ workspaceId }),
    onSuccess: ({ code }) => setInviteCode(code),
    onError,
  });
  const remove = useMutation({
    mutationFn: (member: { workspaceId: string; userId: string }) =>
      trpcClient.workspace.removeMember.mutate(member),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: workspacesQueryKey(userId) }),
    onError,
  });

  return (
    <div className="dashboard-card">
      <div className="dashboard-card__header">
        <div className="flex items-center gap-2 mb-1">
          <Users className="w-4 h-4 text-accent-landing" aria-hidden="true" />
          <h2 className="font-display text-lg font-bold tracking-tight">Workspace</h2>
        </div>
        <p className="text-sm text-muted-landing">
          Every agent using a key from the same workspace shares one memory.
        </p>
      </div>
      <div className="dashboard-card__body space-y-6">
        {workspaces.length > 1 ? (
          <select
            aria-label="Workspace"
            className="input-landing w-full sm:max-w-xs text-sm px-3 py-2"
            value={current?.id}
            onChange={(event) => select(event.target.value)}
          >
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}
              </option>
            ))}
          </select>
        ) : null}

        {current ? (
          <div className="border border-landing">
            {members.map((member) => {
              const self = member.userId === userId;
              return (
                <div
                  key={member.userId}
                  className="flex items-center justify-between gap-4 p-4 border-b border-landing last:border-b-0"
                >
                  <p className="text-sm">
                    <span className="font-semibold">{member.name}</span>{" "}
                    <span className="text-muted-landing">{member.role}</span>
                  </p>
                  {members.length > 1 && (self || current.role === "owner") ? (
                    <button
                      type="button"
                      className="mode-toggle-btn h-8 px-3 text-xs"
                      disabled={remove.isPending}
                      onClick={() => {
                        const question = self
                          ? `Leave ${current.name}? Your keys for it stop working.`
                          : `Remove ${member.name}? Their keys stop working.`;
                        if (confirm(question))
                          remove.mutate({ workspaceId: current.id, userId: member.userId });
                      }}
                    >
                      {self ? "Leave" : "Remove"}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {current?.role === "owner" ? (
          inviteCode ? (
            <div className="space-y-2">
              <p className="text-sm text-muted-landing">
                Send this code to one person. It works once and expires in 7 days.
              </p>
              <code className="block break-all text-xs font-mono px-3 py-2 bg-background border border-landing text-foreground">
                {inviteCode}
              </code>
            </div>
          ) : (
            <button
              type="button"
              className="btn-secondary text-sm"
              disabled={invite.isPending}
              onClick={() => invite.mutate(current.id)}
            >
              Invite someone to {current.name}
            </button>
          )
        ) : null}

        <form
          className="dashboard-key-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (joinCode.trim()) join.mutate(joinCode.trim());
          }}
        >
          <Input
            aria-label="Invitation code"
            placeholder="Invitation code"
            value={joinCode}
            onChange={(event) => setJoinCode(event.target.value)}
            className="input-landing w-full sm:max-w-xs text-sm"
          />
          <button
            type="submit"
            className="btn-secondary dashboard-key-create text-sm"
            disabled={join.isPending || !joinCode.trim()}
          >
            Join workspace
          </button>
        </form>

        <form
          className="dashboard-key-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (teamName.trim()) create.mutate(teamName.trim());
          }}
        >
          <Input
            aria-label="New workspace name"
            placeholder="New workspace name"
            value={teamName}
            onChange={(event) => setTeamName(event.target.value)}
            className="input-landing w-full sm:max-w-xs text-sm"
          />
          <button
            type="submit"
            className="btn-secondary dashboard-key-create text-sm"
            disabled={create.isPending || !teamName.trim()}
          >
            Create workspace
          </button>
        </form>
      </div>
    </div>
  );
}
