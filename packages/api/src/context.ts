import type { Context as HonoContext } from "hono";

import type { Auth } from "@clankeroverflow/auth";
import type { Database } from "@clankeroverflow/db";

import type { PostHogClient } from "./posthog";
import { resolveUserWorkspaceId } from "./workspace";

function getRequestIdentity(headers: Headers) {
  const forwardedFor = headers.get("cf-connecting-ip") ?? headers.get("x-forwarded-for");
  const firstForwardedIp = forwardedFor?.split(",")[0]?.trim();
  return firstForwardedIp ? `ip:${firstForwardedIp}` : "ip:unknown";
}

export type CreateContextOptions = {
  context: HonoContext;
};

type VerifiedApiKey = Exclude<Awaited<ReturnType<Auth["api"]["verifyApiKey"]>>["key"], null>;

type RequestLogFields = Record<string, unknown>;

export function addRequestLogFields(
  ctx: { requestLog?: RequestLogFields },
  fields: RequestLogFields,
) {
  if (!ctx.requestLog) return;

  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      ctx.requestLog[key] = value;
    }
  }
}

export async function createContext({ context }: CreateContextOptions) {
  const cookieHeader = context.req.raw.headers.get("cookie");
  const hasAuthContext = Boolean(cookieHeader);
  const apiKeyHeader = context.req.raw.headers.get("x-clanker-api-key");
  const auth = context.get("auth") as Auth;
  const db = context.get("db") as Database;
  const posthog = context.get("posthog") as PostHogClient | undefined;
  const requestLog = context.get("requestLog") as RequestLogFields | undefined;

  let session = null;

  if (hasAuthContext) {
    try {
      session = await auth.api.getSession({
        headers: {
          cookie: cookieHeader ?? "",
        },
      });
    } catch {
      session = null;
    }
  }

  const verifiedApiKey = apiKeyHeader
    ? await auth.api.verifyApiKey({
        body: {
          key: apiKeyHeader,
        },
      })
    : null;

  if (session?.user) {
    posthog?.identify({
      distinctId: session.user.id,
      properties: {
        email: session.user.email,
        name: session.user.name,
      },
    });
  }

  const apiKey = (verifiedApiKey?.valid ? verifiedApiKey.key : null) as VerifiedApiKey | null;
  const installationId = apiKey?.id ?? null;
  // Authority comes from the server-side credential binding (API key) or the
  // user's own workspace (session) — never from client input, and there is no
  // fallback workspace. Procedures reject requests without a workspace.
  let workspaceId: string | undefined;
  if (apiKey) {
    workspaceId = (apiKey as (VerifiedApiKey & { workspaceId?: string }) | null)?.workspaceId;
  } else if (session?.user?.id) {
    try {
      workspaceId = await resolveUserWorkspaceId(db, session.user.id);
    } catch {
      workspaceId = undefined;
    }
  }
  addRequestLogFields(
    { requestLog },
    {
      auth_type: session?.user ? "session" : apiKey ? "api_key" : "anonymous",
      user_id: session?.user.id,
      api_key_id: apiKey?.id,
      api_key_user_id: apiKey?.referenceId,
      has_session_cookie: hasAuthContext,
      has_api_key_header: Boolean(apiKeyHeader),
      api_key_valid: apiKeyHeader ? Boolean(apiKey) : undefined,
      installation_id: installationId,
      workspace_id: workspaceId,
    },
  );

  return {
    auth,
    db,
    posthog,
    session,
    apiKey,
    installationId,
    workspaceId,
    requestIdentity: getRequestIdentity(context.req.raw.headers),
    requestLog,
  };
}

export type Context = {
  auth: Auth;
  db: Database;
  posthog?: PostHogClient;
  session: Awaited<ReturnType<Auth["api"]["getSession"]>>;
  apiKey: VerifiedApiKey | null;
  /** Stable per-installation identity. API key IDs are never secret values. */
  installationId?: string | null;
  workspaceId?: string;
  requestIdentity?: string;
  requestLog?: RequestLogFields;
};
