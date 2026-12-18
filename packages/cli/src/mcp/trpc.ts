import { createTRPCClient, httpBatchLink } from "@trpc/client";

import type {
  BackendLearnResult,
  DismissSolutionInput,
  LogSolutionInput,
  RecordSolutionUseInput,
  ReportSolutionConflictInput,
  SearchSolutionsInput,
  SolutionResult,
  StoredSolution,
  VoteSolutionInput,
} from "./backend";

export type HostedTrpcClient = {
  solutions: {
    log: { mutate(input: LogSolutionInput): Promise<{ id: string }> };
    learn: { mutate(input: Record<string, unknown>): Promise<BackendLearnResult> };
    dismiss: { mutate(input: DismissSolutionInput): Promise<unknown> };
    recordUse: { mutate(input: RecordSolutionUseInput): Promise<unknown> };
    reportConflict: { mutate(input: ReportSolutionConflictInput): Promise<unknown> };
    search: {
      query(input: SearchSolutionsInput & { mode: "keyword" }): Promise<SolutionResult[]>;
    };
    getById: {
      query(input: {
        id: string;
        repositoryId?: string;
        includeLegacy?: boolean;
      }): Promise<StoredSolution>;
    };
    vote: { mutate(input: VoteSolutionInput): Promise<unknown> };
  };
};

export function createTrpcClient(options: {
  serverUrl: string;
  apiKey: string;
  workspaceId?: string;
  installationId?: string;
  installationCredential?: string;
  repositoryId?: string;
}) {
  return createTRPCClient<any>({
    links: [
      httpBatchLink({
        url: `${options.serverUrl}/trpc`,
        fetch(url, fetchOptions) {
          const { signal: _signal, ...rest } = fetchOptions ?? {};
          return fetch(url, rest);
        },
        headers() {
          return {
            ...(options.apiKey ? { "x-clanker-api-key": options.apiKey } : {}),
            ...(options.workspaceId ? { "x-clanker-workspace-id": options.workspaceId } : {}),
            ...(options.installationId
              ? { "x-clanker-installation-id": options.installationId }
              : {}),
            ...(options.installationCredential
              ? { "x-clanker-installation-credential": options.installationCredential }
              : {}),
            ...(options.repositoryId ? { "x-clanker-repository-id": options.repositoryId } : {}),
          };
        },
      }),
    ],
  }) as unknown as HostedTrpcClient;
}
