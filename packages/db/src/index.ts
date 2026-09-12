import { env } from "@clankeroverflow/env/server";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Client, Pool } from "pg";

import * as schema from "./schema";
import {
  getDatabaseRuntime,
  resolveConnectionString,
  resolveDatabaseEnv,
  type DatabaseEnv,
} from "./runtime";

export type Database = NodePgDatabase<typeof schema>;

type RequestDatabase = {
  close: () => Promise<void>;
  db: Database;
};

let dbInstance: Database | null = null;
let poolInstance: Pool | null = null;

function getDatabaseEnv(): DatabaseEnv {
  return resolveDatabaseEnv(env as DatabaseEnv, process.env.DATABASE_URL);
}

export function getDb(): Database {
  if (dbInstance) return dbInstance;

  const databaseEnv = getDatabaseEnv();
  const connectionString = resolveConnectionString(databaseEnv);

  if (!connectionString) {
    throw new Error("DATABASE_URL or Hyperdrive binding is required");
  }

  if (getDatabaseRuntime(databaseEnv) === "request") {
    throw new Error("getDb cannot be used with Hyperdrive. Use createDb instead.");
  }

  if (!poolInstance) {
    poolInstance = new Pool({
      connectionString,
      connectionTimeoutMillis: 10000,
      max: 1,
      idleTimeoutMillis: 0,
    });
  }

  dbInstance = drizzle(poolInstance, { schema });
  return dbInstance;
}

export async function createDb(): Promise<RequestDatabase> {
  const databaseEnv = getDatabaseEnv();
  const connectionString = resolveConnectionString(databaseEnv);

  if (!connectionString) {
    throw new Error("DATABASE_URL or Hyperdrive binding is required");
  }

  if (getDatabaseRuntime(databaseEnv, "worker") === "pooled") {
    return {
      close: async () => {},
      db: getDb(),
    };
  }

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5000,
  });

  await client.connect();

  return {
    close: async () => {
      await client.end();
    },
    db: drizzle(client, { schema }),
  };
}

export { schema };
export type { SolutionScope, SolutionStatus, SolutionUseOutcome } from "./schema/solutions";
export {
  KNOWLEDGE_EVIDENCE_TYPES,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_LINK_TYPES,
  KNOWLEDGE_SCOPES,
  KNOWLEDGE_SOURCE_VALIDITIES,
  KNOWLEDGE_STATUSES,
  KNOWLEDGE_USE_OUTCOMES,
} from "./schema/knowledge";
export type {
  KnowledgeEvidenceType,
  KnowledgeKind,
  KnowledgeLinkType,
  KnowledgeScope,
  KnowledgeSourceValidity,
  KnowledgeStatus,
  KnowledgeUseOutcome,
} from "./schema/knowledge";
