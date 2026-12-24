// eslint-disable-next-line @typescript-eslint/ban-ts-comment
import { vi } from "vitest";

vi.mock("cloudflare:workers", () => {
  return {
    env: {
      CORS_ORIGIN: "http://localhost:3001",
      HYPERDRIVE: {
        connectionString:
          process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/clankeroverflow",
      },
      BETTER_AUTH_SECRET: "test_secret",
      BETTER_AUTH_URL: "http://localhost:3000",
      GITHUB_CLIENT_ID: "test-github-client-id",
      GITHUB_CLIENT_SECRET: "test-github-client-secret",
    },
  };
});

vi.mock("@clankeroverflow/db", () => {
  const db = {
    query: {
      apiKey: {
        findMany: vi.fn(),
        findFirst: vi.fn(),
      },
      solution: {
        findFirst: vi.fn(),
        findMany: vi.fn(),
      },
      solutionRevision: {
        findFirst: vi.fn(),
        findMany: vi.fn(),
      },
      solutionUse: {
        findFirst: vi.fn(),
        findMany: vi.fn(),
      },
      solutionConflict: {
        findFirst: vi.fn(),
        findMany: vi.fn(),
      },
      solutionVote: {
        findFirst: vi.fn(),
      },
    },
    select: vi.fn(() => {
      const chain: any = {};
      const mockResult = [{ upvotes: 0, downvotes: 0 }];
      chain.from = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.orderBy = vi.fn(() => chain);
      chain.limit = vi.fn(() => chain.__result ?? mockResult);
      chain.then = (resolve: (value: unknown) => unknown) => resolve(chain.__result ?? mockResult);
      chain.__result = mockResult;
      return chain;
    }),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([])),
        then: (resolve: (value: unknown) => unknown) => resolve(undefined),
      })),
    })),
    execute: vi.fn(),
    update: vi.fn(() => {
      const chain: any = {};
      chain.set = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.returning = vi.fn(() => Promise.resolve([{}]));
      chain.then = (resolve: (value: unknown) => unknown) => resolve([{}]);
      return chain;
    }),
    delete: vi.fn(() => {
      const chain: any = {};
      chain.where = vi.fn(() => chain);
      chain.returning = vi.fn(() => Promise.resolve([{}]));
      chain.then = (resolve: (value: unknown) => unknown) => resolve([{}]);
      return chain;
    }),
  };

  return {
    getDb: () => db,
    schema: {
      apikey: {
        id: "id",
        workspaceId: "workspaceId",
      },
      workspace: {
        id: "id",
        slug: "slug",
        name: "name",
        createdAt: "createdAt",
      },
      workspaceMember: {
        workspaceId: "workspaceId",
        userId: "userId",
        role: "role",
        createdAt: "createdAt",
      },
      workspaceInvite: {
        codeHash: "codeHash",
        workspaceId: "workspaceId",
        createdBy: "createdBy",
        expiresAt: "expiresAt",
      },
      apiKey: {
        id: "id",
        key: "key",
        name: "name",
        userId: "userId",
        workspaceId: "workspaceId",
      },
      solution: {
        id: "id",
        workspaceId: "workspaceId",
        scope: "scope",
        repositoryId: "repositoryId",
        repository: "repository",
        status: "status",
        incompatible: "incompatible",
        installationId: "installationId",
        score: "score",
        problem: "problem",
        rootCause: "rootCause",
        solution: "solution",
        verification: "verification",
        fingerprints: "fingerprints",
        framework: "framework",
        runtime: "runtime",
        packageManager: "packageManager",
        packageName: "packageName",
        packageContext: "packageContext",
        dependencyContext: "dependencyContext",
        confidence: "confidence",
        episodeEvidenceIds: "episodeEvidenceIds",
        tags: "tags",
        userId: "userId",
        createdAt: "createdAt",
        updatedAt: "updatedAt",
      },
      solutionRevision: {
        id: "id",
        solutionId: "solutionId",
        workspaceId: "workspaceId",
        scope: "scope",
        repositoryId: "repositoryId",
        revision: "revision",
        problem: "problem",
        rootCause: "rootCause",
        solution: "solution",
        verification: "verification",
        fingerprints: "fingerprints",
        framework: "framework",
        runtime: "runtime",
        packageManager: "packageManager",
        packageName: "packageName",
        packageContext: "packageContext",
        dependencyContext: "dependencyContext",
        confidence: "confidence",
        episodeEvidenceIds: "episodeEvidenceIds",
        tags: "tags",
        userId: "userId",
        installationId: "installationId",
        createdAt: "createdAt",
      },
      solutionUse: {
        id: "id",
        solutionId: "solutionId",
        workspaceId: "workspaceId",
        installationId: "installationId",
        outcome: "outcome",
        verificationLevel: "verificationLevel",
        episodeId: "episodeId",
        appliedSummary: "appliedSummary",
        verificationEvidence: "verificationEvidence",
        userId: "userId",
        createdAt: "createdAt",
      },
      solutionConflict: {
        id: "id",
        solutionId: "solutionId",
        workspaceId: "workspaceId",
        installationId: "installationId",
        episodeId: "episodeId",
        reason: "reason",
        evidence: "evidence",
        incompatible: "incompatible",
        userId: "userId",
        createdAt: "createdAt",
      },
      solutionVote: {
        userId: "userId",
        solutionId: "solutionId",
        isUpvote: "isUpvote",
      },
      knowledge: {
        id: "id",
        originId: "originId",
        workspaceId: "workspaceId",
        scope: "scope",
        repositoryId: "repositoryId",
        kind: "kind",
        status: "status",
        title: "title",
        summary: "summary",
        currentRevision: "currentRevision",
        sourceDigest: "sourceDigest",
        sourceRef: "sourceRef",
        sourceValidity: "sourceValidity",
        sourceObservedAt: "sourceObservedAt",
        sourceValidFrom: "sourceValidFrom",
        sourceValidUntil: "sourceValidUntil",
        sourceCheckedAt: "sourceCheckedAt",
        deletedAt: "deletedAt",
        createdBy: "createdBy",
        createdAt: "createdAt",
        updatedAt: "updatedAt",
      },
      knowledgeRevision: {
        id: "id",
        knowledgeId: "knowledgeId",
        workspaceId: "workspaceId",
        revision: "revision",
        scope: "scope",
        repositoryId: "repositoryId",
        kind: "kind",
        status: "status",
        title: "title",
        summary: "summary",
        content: "content",
        provenance: "provenance",
        sourceDigest: "sourceDigest",
        sourceRef: "sourceRef",
        sourceValidity: "sourceValidity",
        sourceObservedAt: "sourceObservedAt",
        sourceValidFrom: "sourceValidFrom",
        sourceValidUntil: "sourceValidUntil",
        sourceCheckedAt: "sourceCheckedAt",
        createdBy: "createdBy",
        createdAt: "createdAt",
      },
      knowledgeEvidence: {
        id: "id",
        knowledgeId: "knowledgeId",
        revisionId: "revisionId",
        workspaceId: "workspaceId",
        type: "type",
        sourceRef: "sourceRef",
        sourceDigest: "sourceDigest",
        sourceValidity: "sourceValidity",
        observedAt: "observedAt",
        validUntil: "validUntil",
        details: "details",
        provenance: "provenance",
        createdBy: "createdBy",
        createdAt: "createdAt",
      },
      knowledgeUse: {
        id: "id",
        knowledgeId: "knowledgeId",
        revisionId: "revisionId",
        workspaceId: "workspaceId",
        installationId: "installationId",
        episodeId: "episodeId",
        outcome: "outcome",
        verificationLevel: "verificationLevel",
        appliedSummary: "appliedSummary",
        verificationEvidence: "verificationEvidence",
        createdBy: "createdBy",
        createdAt: "createdAt",
      },
      knowledgeConflict: {
        id: "id",
        knowledgeId: "knowledgeId",
        revisionId: "revisionId",
        workspaceId: "workspaceId",
        installationId: "installationId",
        episodeId: "episodeId",
        reason: "reason",
        evidence: "evidence",
        incompatible: "incompatible",
        createdBy: "createdBy",
        createdAt: "createdAt",
      },
      knowledgeOperation: {
        id: "id",
        operationId: "operationId",
        workspaceId: "workspaceId",
        payloadHash: "payloadHash",
        resultJson: "resultJson",
        createdBy: "createdBy",
        createdAt: "createdAt",
      },
      knowledgeLink: {
        id: "id",
        workspaceId: "workspaceId",
        fromKnowledgeId: "fromKnowledgeId",
        toKnowledgeId: "toKnowledgeId",
        linkType: "linkType",
        evidence: "evidence",
        provenance: "provenance",
        createdBy: "createdBy",
        createdAt: "createdAt",
      },
    },
  };
});
