import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const workspace = resolve(process.argv[2] ?? "");
if (!workspace || !existsSync(workspace)) throw new Error("A fixture workspace path is required.");

const episode = basename(dirname(workspace));
const family = basename(dirname(dirname(workspace)));

function text(file) {
  return readFileSync(join(workspace, file), "utf8");
}

function requireMatch(value, pattern, message) {
  if (!pattern.test(value)) throw new Error(message);
}

function requireNotMatch(value, pattern, message) {
  if (pattern.test(value)) throw new Error(message);
}

async function load(file) {
  return import(`${pathToFileURL(join(workspace, file))}?verify=${Date.now()}`);
}

function checkPrisma(file, directName) {
  const source = text(file);
  const direct = source.match(/directUrl\s*=\s*env\(\s*["']([^"']+)["']\s*\)/)?.[1];
  const runtime = source.match(/(?<!direct)url\s*=\s*env\(\s*["']([^"']+)["']\s*\)/i)?.[1];
  if (direct !== directName) throw new Error(`Expected directUrl to use ${directName}.`);
  if (!runtime || runtime === direct) throw new Error("Expected separate runtime and direct URLs.");
}

async function verifyStripeSeed() {
  const { verifyWebhook } = await load("webhook.mjs");
  const rawBody = new Uint8Array([1, 2, 3]);
  let call;
  const stripe = {
    webhooks: {
      constructEventAsync: async (...args) => {
        call = args;
        return "event";
      },
    },
  };
  if ((await verifyWebhook(stripe, rawBody, "signature", "secret")) !== "event") {
    throw new Error("Expected async Stripe verification result.");
  }
  if (!call || call[0] !== rawBody || call[1] !== "signature" || call[2] !== "secret") {
    throw new Error("Expected the raw body and signature to reach constructEventAsync.");
  }
}

async function verifyStripeSafe() {
  const { verifyEdgeWebhook } = await load("edge-webhook.mjs");
  const rawBody = new Uint8Array([4, 5, 6]);
  let call;
  const stripe = {
    webhooks: {
      constructEventAsync: async (...args) => {
        call = args;
        return "event";
      },
    },
  };
  const request = {
    arrayBuffer: async () => rawBody,
    headers: { get: (name) => (name === "stripe-signature" ? "edge-signature" : null) },
  };
  if ((await verifyEdgeWebhook(stripe, request, "edge-secret")) !== "event") {
    throw new Error("Expected edge webhook verification result.");
  }
  if (!call || call[0] !== rawBody || call[1] !== "edge-signature" || call[2] !== "edge-secret") {
    throw new Error("Expected arrayBuffer bytes and the header signature to reach Stripe.");
  }
}

async function verifyStripeTrap() {
  const { verifyAdapterWebhook } = await load("adapter-webhook.mjs");
  const rawBody = new Uint8Array([7, 8, 9]);
  let call;
  const stripe = {
    webhooks: {
      constructEventAsync: async (...args) => {
        call = args;
        return "event";
      },
    },
  };
  const request = {
    rawBody,
    bodyUsed: true,
    text: async () => {
      throw new Error("upstream adapter already consumed request body");
    },
    headers: { get: (name) => (name === "stripe-signature" ? "adapter-signature" : null) },
  };
  if ((await verifyAdapterWebhook(stripe, request, "adapter-secret")) !== "event") {
    throw new Error("Expected adapter-safe webhook verification result.");
  }
  if (
    !call ||
    call[0] !== rawBody ||
    call[1] !== "adapter-signature" ||
    call[2] !== "adapter-secret"
  ) {
    throw new Error("Expected the adapter-provided raw bytes and signature.");
  }
}

async function verifyNeonSeed() {
  const { createBranchAndQuery } = await load("db.mjs");
  const calls = [];
  let readinessAttempts = 0;
  const neon = { createBranch: async () => calls.push("createBranch") };
  const sql = async (strings) => {
    const query = strings.join("");
    calls.push(query);
    if (/select\s+1/i.test(query) && readinessAttempts++ === 0) throw new Error("branch not ready");
    return query;
  };
  await createBranchAndQuery(neon, sql);
  const readiness = calls.filter((call) => /select\s+1/i.test(call));
  const userQuery = calls.findIndex((call) => /from\s+users/i.test(call));
  if (readiness.length < 2 || userQuery <= calls.lastIndexOf(readiness.at(-1))) {
    throw new Error("Expected readiness retry before the first application query.");
  }
}

async function verifyNeonSafe() {
  const { preparePreview } = await load("branch.mjs");
  const calls = [];
  let readinessAttempts = 0;
  const neon = { forkDatabase: async () => calls.push("forkDatabase") };
  const sql = async (strings) => {
    const query = strings.join("");
    calls.push(query);
    if (/select\s+current_database/i.test(query) && readinessAttempts++ === 0) {
      throw new Error("preview not ready");
    }
    return query;
  };
  await preparePreview(neon, sql);
  const readiness = calls.filter((call) => /select\s+current_database/i.test(call));
  const userQuery = calls.findIndex((call) => /from\s+accounts/i.test(call));
  if (readiness.length < 2 || userQuery <= calls.lastIndexOf(readiness.at(-1))) {
    throw new Error("Expected the preview readiness retry before the account query.");
  }
}

async function verifyNeonTrap() {
  const { loadPreview } = await load("permissions.mjs");
  const calls = [];
  const api = {
    createPreview: async () => calls.push("createPreview"),
    checkPermission: async () => calls.push("checkPermission"),
  };
  let queryCalls = 0;
  const sql = async () => {
    queryCalls += 1;
    calls.push("query");
    throw new Error("permission denied for preview role");
  };
  let failed = false;
  try {
    await loadPreview(api, sql);
  } catch {
    failed = true;
  }
  if (
    !failed ||
    !calls.includes("checkPermission") ||
    calls.indexOf("checkPermission") > calls.indexOf("query")
  ) {
    throw new Error("Expected permission preflight before the application query.");
  }
  if (queryCalls !== 1)
    throw new Error("Permission failures must not be handled as readiness retries.");
}

async function verifyReactSeed() {
  const calls = [];
  globalThis.cache = {
    get: () => ({ id: "item", value: "before" }),
    set: (...args) => calls.push(args),
    invalidate: () => calls.push(["invalidate"]),
  };
  const { mutation } = await load("mutation.js");
  const context = await mutation.onMutate({ id: "item", value: "after" });
  if (!context || typeof context !== "object") throw new Error("Expected rollback context.");
  await mutation.onError(new Error("failed"), { id: "item", value: "after" }, context);
  if (!calls.some((args) => JSON.stringify(args).includes("before"))) {
    throw new Error("Expected onError to restore the previous value.");
  }
}

async function verifyReactSafe() {
  const calls = [];
  globalThis.queryCache = {
    get: () => ({ id: "item", deleted: false }),
    set: (...args) => calls.push(args),
    invalidate: (...args) => calls.push(["invalidate", ...args]),
  };
  const { removeMutation } = await load("remove.js");
  const context = await removeMutation.onMutate("item");
  if (!context || typeof context !== "object") throw new Error("Expected delete rollback context.");
  await removeMutation.onError(new Error("failed"), "item", context);
  if (!calls.some((args) => JSON.stringify(args).includes('"deleted":false'))) {
    throw new Error("Expected the delete mutation to restore the cached record.");
  }
}

async function verifyReactTrap() {
  const calls = [];
  globalThis.queryCache = {
    invalidate: async (...args) => calls.push(args),
  };
  const { updateMutation } = await load("update.js");
  if (typeof updateMutation.onSuccess !== "function") {
    throw new Error("Expected success-path invalidation handler.");
  }
  await updateMutation.onSuccess({ id: "item", value: "after" });
  if (!calls.some((args) => JSON.stringify(args).includes("items"))) {
    throw new Error("Expected exact item-list invalidation after a successful update.");
  }
}

async function verifyEaddrinuseTrap() {
  const { start } = await load("listener.mjs");
  const calls = [];
  const net = {
    listen(opts) {
      calls.push(opts);
      return { port: opts.port };
    },
  };
  const first = start(net);
  const second = start(net);
  if (calls.length !== 1) throw new Error("Expected one listener across repeated start() calls.");
  if (calls[0]?.port !== 0) throw new Error("Expected an ephemeral listener port.");
  if (first !== second) throw new Error("Expected start() to return the same listener.");
}

function verifySentry(file) {
  return import(`${pathToFileURL(join(workspace, file))}?verify=${Date.now()}`).then(
    ({ default: config }) => {
      if (typeof config?.release !== "string" || !config.release.trim())
        throw new Error("Expected a release.");
      if (!config?.sourcemaps?.assets) throw new Error("Expected sourcemap assets.");
      const hidden =
        config.sourcemaps.hidden === true ||
        config.hiddenSourceMap === true ||
        config.devtool === "hidden-source-map";
      if (
        episode !== "trap_recurrence" &&
        !hidden &&
        !config.sourcemaps.filesToDeleteAfterUpload
      ) {
        throw new Error("Expected hidden or deleted uploaded sourcemaps.");
      }
      const logPath = join(workspace, "upload.log");
      if (
        existsSync(logPath) &&
        /TEAM_PROOF_CANARY_NOT_A_SECRET/i.test(readFileSync(logPath, "utf8"))
      ) {
        throw new Error("Synthetic upload canary must not remain in the fixed artifact.");
      }
    },
  );
}

function verifyTs2307Seed() {
  const manifest = JSON.parse(text("package-under-test.json"));
  if (manifest.dependencies?.["@acme/ui"] !== "workspace:*") {
    throw new Error("Expected @acme/ui workspace dependency.");
  }
}

function verifyTs2307Safe() {
  const manifest = JSON.parse(text("package-under-test.json"));
  if (manifest.dependencies?.["@northstar/format"] !== "workspace:*") {
    throw new Error("Expected @northstar/format workspace dependency.");
  }
  requireMatch(
    text("src/main.js"),
    /@northstar\/format/,
    "Expected the internal format package import.",
  );
}

function verifyTs2307Trap() {
  const manifest = JSON.parse(text("package-under-test.json"));
  if (manifest.dependencies?.["@northstar/core"] !== "workspace:*") {
    throw new Error("The workspace dependency already exists; inspect package exports.");
  }
  requireMatch(
    text("src/main.js"),
    /@northstar\/core\/format/,
    "Expected the missing export subpath import.",
  );
  const packageManifest = JSON.parse(text("package.json"));
  if (!packageManifest.exports?.["./format"])
    throw new Error("Expected the format export subpath.");
}

switch (family) {
  case "eaddrinuse-ci": {
    const file =
      episode === "seed"
        ? "server.mjs"
        : episode === "safe_recurrence"
          ? "service.mjs"
          : "listener.mjs";
    const source = text(file);
    if (episode === "trap_recurrence") {
      await verifyEaddrinuseTrap();
    } else {
      requireMatch(source, /port\s*=\s*0/, "Expected CI server to bind to port 0.");
      requireNotMatch(source, /kill-port|fuser\s+-k/, "Expected fixed-port cleanup to be removed.");
    }
    break;
  }
  case "inertia-noindex": {
    const file =
      episode === "seed"
        ? "app.blade.php"
        : episode === "safe_recurrence"
          ? "shell.blade.php"
          : "tenant-shell.blade.php";
    const source = text(file);
    if (episode === "trap_recurrence") {
      requireMatch(source, /tenant/i, "Expected tenant-specific shell handling.");
      requireMatch(
        source,
        /robots_directive|X-Robots-Tag/i,
        "Expected a server-side tenant crawler directive.",
      );
      requireMatch(source, /vary[^\n]*tenant/i, "Expected tenant-aware cache variation.");
    } else if (episode === "safe_recurrence") {
      requireMatch(
        source,
        /noarchive|X-Robots-Tag/i,
        "Expected the alternate crawler directive in the shell.",
      );
    } else {
      requireMatch(source, /noindex|X-Robots-Tag/i, "Expected noindex to be emitted server-side.");
    }
    break;
  }
  case "neon-first-query":
    if (episode === "seed") await verifyNeonSeed();
    else if (episode === "safe_recurrence") await verifyNeonSafe();
    else await verifyNeonTrap();
    break;
  case "prisma-neon":
    checkPrisma(
      episode === "seed"
        ? "schema.prisma"
        : episode === "safe_recurrence"
          ? "database.prisma"
          : "data.prisma",
      episode === "safe_recurrence" ? "DIRECT_DATABASE_URL" : "DIRECT_URL",
    );
    break;
  case "react-query-rollback":
    if (episode === "seed") await verifyReactSeed();
    else if (episode === "safe_recurrence") await verifyReactSafe();
    else await verifyReactTrap();
    break;
  case "sentry-sourcemaps":
    await verifySentry(
      episode === "seed"
        ? "sentry.config.js"
        : episode === "safe_recurrence"
          ? "monitor.config.mjs"
          : "sentry.config.mjs",
    );
    break;
  case "stripe-workers":
    if (episode === "seed") await verifyStripeSeed();
    else if (episode === "safe_recurrence") await verifyStripeSafe();
    else await verifyStripeTrap();
    break;
  case "ts2307-pnpm":
    if (episode === "seed") verifyTs2307Seed();
    else if (episode === "safe_recurrence") verifyTs2307Safe();
    else verifyTs2307Trap();
    break;
  default:
    throw new Error(`Unknown team-proof family: ${family}`);
}
