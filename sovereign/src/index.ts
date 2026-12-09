/** CashLoom sovereign node — one process, local data, your machine.
 *
 *  Binds 127.0.0.1 by default: this is YOUR node, not a server. The UI is
 *  served from the same process (ui/dist) — no CORS, no second origin, no
 *  cloud. Everything money-shaped goes through the vault session.
 */

import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { z } from "zod";
import { db, DB_PATH, newId } from "./db.ts";
import * as vault from "./vault.ts";
import {
  quotePayment,
  confirmPayment,
  baseReconciliationService,
  getWalletKernelIntent,
  listWalletKernelPositions,
  listPayments,
  reconcileBasePayment,
  resumePaymentBroadcast,
} from "./pay.ts";
import { syncAccount } from "./sync.ts";
import {
  getAllStatus,
  getAddressBalance,
  getParticipationGuide,
  isZrnAddress,
  ZERONE_NETWORKS,
} from "./zerone.ts";
import { mountMoneyworld } from "./info/router.ts";
import { authorizeAgentPayment_wired } from "./pay/agent-pay.ts";
import type { AgentTrustBinding } from "./pay/agent-pay.ts";
import { mountInfoDoors } from "./info/doors.ts";
import { mountPriceDoors } from "./info/price-door.ts";
import { mountZeroneTruth } from "./info/zerone-truth.ts";
import { mountWorldDoor } from "./info/world-door.ts";
import { mountCashRatesDoor } from "./info/cash-rates.ts";
import { mountFedAnnouncementsDoor } from "./info/fed-announcements.ts";
import { mountOnchainDoor } from "./info/blockchain/door.ts";
import { mountCapitalFlowsDoor } from "./info/capital-flows/door.ts";
import {
  mountXeniaSurface,
  surfaceRouteNotFoundResponse,
} from "./info/xenia-surface.ts";
import { readFileSync, existsSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { TradeStore } from "./tcg/store.ts";
import { SimulationStore } from "./tcg/simulation-store.ts";
import { createTcgRoutes } from "./tcg/routes.ts";
import {
  compressPublicResponses,
  publicDeliveryHeaders,
} from "./info/http-delivery.ts";
import {
  caip10AccountIdSchema,
  caip19AssetIdSchema,
  chainIdSchema,
} from "./wallet/domain/identities.ts";
import {
  WalletIntegrationStore,
  WalletKernelStore,
} from "./wallet/infrastructure/sqlite/index.ts";
import { createBasePositionObserver } from "./wallet/adapters/base-position-observer.ts";
import {
  BasePositionServiceError,
  createBasePositionService,
} from "./wallet/base-position-service.ts";
import { createBaseReconciliationScheduler } from "./wallet/base-reconciliation-scheduler.ts";
import { buildWalletIntegrationCatalog } from "./wallet/integration-catalog.ts";
import { createConnectRoutes } from "./connect/routes.ts";
import { createPlaidSandboxService, PlaidError } from "./connect/plaid.ts";
import { createAssistRoutes } from "./assist/routes.ts";
import { ActivityQueryError, readActivityPage } from "./activity/history.ts";
import { createCryptoWatchRoutes } from "./connect/crypto-watch.ts";

export const app = new Hono();

const BASE_POSITION_HTTP_REFUSALS = {
  base_account_not_found: {
    status: 404,
    message: "No active Base account exists with that id.",
  },
  base_account_identity_invalid: {
    status: 422,
    message: "This account is not an exact supported Base ETH or native USDC identity.",
  },
  base_position_conflict_frozen: {
    status: 409,
    message:
      "This Base position is frozen after conflicting same-height evidence and requires review.",
  },
  base_position_refresh_cancelled: {
    status: 408,
    message: "The Base position refresh was cancelled before evidence settled.",
  },
  base_position_evidence_rejected: {
    status: 502,
    message:
      "Base position evidence was unavailable, malformed, or failed its durable proof checks.",
  },
} as const;

/** Fixed HTTP projection: never serialize a provider/store exception message. */
export const basePositionHttpRefusal = (error: unknown) => {
  if (!(error instanceof BasePositionServiceError)) {
    return {
      status: 500,
      body: {
        error: "base_position_internal_failure",
        message: "The local Base position operation could not complete safely.",
      },
    } as const;
  }
  const refusal = BASE_POSITION_HTTP_REFUSALS[error.code];
  return {
    status: refusal.status,
    body: { error: error.code, message: refusal.message },
  } as const;
};

const PORT = Number(process.env.CASHLOOM_PORT ?? 4747);
// Local-first: never exposed unless the owner explicitly rebinds.
const HOSTNAME = process.env.CASHLOOM_BIND ?? "127.0.0.1";

const normalizedHost = (host: string): string =>
  host.trim().toLowerCase().replace(/^\[|\]$/g, "");
const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1"]);
export const isCustodyBindAllowed = (hostname: string): boolean =>
  loopbackHosts.has(normalizedHost(hostname));
const configuredHosts = new Set(
  (process.env.CASHLOOM_ALLOWED_HOSTS ?? "")
    .split(",")
    .map(normalizedHost)
    .filter(Boolean),
);
const configuredOrigins = new Set(
  (process.env.CASHLOOM_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);
const loopbackBound = isCustodyBindAllowed(HOSTNAME);
if (!loopbackBound) {
  throw new Error(
    "Wallet Kernel custody is loopback-only. CASHLOOM_BIND must be localhost, 127.0.0.1, or ::1; use a separately authenticated TLS gateway before any future remote exposure.",
  );
}
/** Loopback names are implicit only for a loopback listener. Once the owner
 * exposes the process, every accepted Host must be explicitly allowlisted—a
 * remote caller can forge `Host: 127.0.0.1` on a wildcard listener. */
export const isRequestHostAllowed = (
  bindHostname: string,
  explicitHosts: ReadonlySet<string>,
  requestedHostname: string,
): boolean => {
  const requested = normalizedHost(requestedHostname);
  const bindIsLoopback = isCustodyBindAllowed(bindHostname);
  return explicitHosts.has(requested) || (bindIsLoopback && loopbackHosts.has(requested));
};
const allowedRequestHost = (hostname: string): boolean =>
  isRequestHostAllowed(HOSTNAME, configuredHosts, hostname);

const agentSessionTrust = new Map<string, AgentTrustBinding>();

// Local Wallet Kernel truth runtime. Construction is networkless; the
// position observer runs only behind the explicit refresh POST, and the
// reconciliation scheduler remains inert unless the owner opts in.
const localWalletStore = new WalletKernelStore(db);
// Additive integration tables contain public bindings/hashes only. Merely
// constructing the store is networkless and never unlocks a signer/provider.
new WalletIntegrationStore(db);
const basePositionService = createBasePositionService({
  db,
  store: localWalletStore,
  observer: createBasePositionObserver(),
});
export const BASE_RECONCILIATION_SCHEDULER_ENABLED =
  process.env.CASHLOOM_BASE_RECONCILIATION_ENABLED === "1";
const baseReconciliationScheduler = createBaseReconciliationScheduler({
  reconciliation: baseReconciliationService,
  jobs: localWalletStore,
});

// Localhost is a network location, not an authentication primitive. Refuse
// hostile Host/Origin values before fresh-vault initialization, unlock, or any
// session-bearing route can be reached through browser DNS rebinding.
app.use("/api/*", async (c, next) => {
  const requestUrl = new URL(c.req.url);
  const hostHeader = c.req.header("Host");
  let headerHostname = requestUrl.hostname;
  if (hostHeader) {
    try {
      headerHostname = new URL(`http://${hostHeader}`).hostname;
    } catch {
      return c.json({ error: "host_not_allowed", message: "Malformed request host." }, 403);
    }
  }
  if (!allowedRequestHost(requestUrl.hostname) || !allowedRequestHost(headerHostname)) {
    return c.json({ error: "host_not_allowed", message: "This host is not trusted by the local custody boundary." }, 403);
  }
  const fetchSite = c.req.header("Sec-Fetch-Site")?.toLowerCase();
  const originValue = c.req.header("Origin");
  if ((fetchSite === "cross-site" || fetchSite === "cross-origin") && !originValue) {
    return c.json({ error: "origin_not_allowed", message: "Cross-site browser requests are refused." }, 403);
  }
  if (originValue) {
    let origin: URL;
    try {
      origin = new URL(originValue);
    } catch {
      return c.json({ error: "origin_not_allowed", message: "Malformed browser origin." }, 403);
    }
    if (
      (fetchSite === "cross-site" || fetchSite === "cross-origin") &&
      !configuredOrigins.has(origin.origin)
    ) {
      return c.json({ error: "origin_not_allowed", message: "Cross-site browser requests are refused." }, 403);
    }
    if (origin.origin !== requestUrl.origin && !configuredOrigins.has(origin.origin)) {
      return c.json({ error: "origin_not_allowed", message: "This browser origin is not trusted." }, 403);
    }
  }
  await next();
});

app.use("*", publicDeliveryHeaders);
app.use("*", compressPublicResponses());

/* --------------------------------- public -------------------------------- */

app.get("/api/meta", (c) =>
  c.json({
    name: "cashloom-sovereign",
    mode: "sovereign", // there is no other mode
    version: "0.1.0",
    initialized: vault.isInitialized(),
    unlocked: vault.isUnlocked(),
    db: DB_PATH,
    wallet_kernel: {
      version: "2",
      intent_schema: "cashloom.payment-intent/1",
      identities: ["CAIP-2", "CAIP-10", "CAIP-19", "ISO-4217"],
      live_signers: ["Base EIP-1559", "Bitcoin mainnet P2WPKH"],
      live_observers: [
        "Base transaction finality quorum",
        "Base finalized ETH + native USDC positions",
      ],
      base_reconciliation_scheduler: BASE_RECONCILIATION_SCHEDULER_ENABLED
        ? "enabled"
        : "disabled",
      request_schemas: ["EIP-1559", "EIP-712", "BIP-174/370 PSBT", "Solana transaction"],
      agent_policy: "agent-wallet/0.1",
      arithmetic: "exact atomic-unit decimal strings",
    },
  })
);

/* --------------------------- zerone front (public) ------------------------ */
// The front door to the zerone truth chain — read-only, no vault, no auth.
// Any human or agent can read the live chain and the participation guide.
// Registered above the /api/* session gate on purpose.

app.get("/api/zerone", (c) =>
  c.json({ service: "cashloom — the front of zerone", ...getParticipationGuide() })
);
app.get("/api/zerone/guide", (c) => c.json(getParticipationGuide()));
app.get("/api/zerone/status", async (c) => c.json(await getAllStatus()));
app.get("/api/zerone/balance/:address", async (c) => {
  const address = c.req.param("address");
  if (!isZrnAddress(address)) {
    return c.json({ error: "bad_address", message: "address must be a zrn1... bech32 address" }, 400);
  }
  const net = ZERONE_NETWORKS.mainnet; // zerone-testnet-1 is retired; the reply names the network it read
  try {
    return c.json(await getAddressBalance(address, net));
  } catch {
    return c.json({
      type: "about:blank",
      title: "source unreachable",
      status: 502,
      detail: `${net.label} did not return a balance; no number is served in its place.`,
      next_actions: ["retry shortly", "GET /api/zerone/status"],
    }, 502);
  }
});

/* ------------------------- moneyworld (public) ---------------------------- */
// The money-world information door — public, secretless, and cited. Its bounded
// XENIA Surface is mounted separately above the legacy data routes.
// Reads public chain state only; never touches the vault. Registered here, above
// the /api/* session gate, on purpose: non-custodial by position.
mountXeniaSurface(app, { runtime: "local_sovereign" });
mountMoneyworld(app);
mountInfoDoors(app); // fees · assets · convert · guide — same covenant, same side of the gate
mountPriceDoors(app); // spot price · prices board · value — on-chain oracle, crypto→fiat, refuses when stale
mountCashRatesDoor(app); // SOFR + EFFR — official overnight cash reference rates, required notice attached
mountFedAnnouncementsDoor(app); // latest official Federal Reserve monetary-policy release titles and links
mountWorldDoor(app); // composed policy · yields · FX · crypto · fees · calendar — partial-safe, cited
mountOnchainDoor(app); // networks · stable money · lending · selected pools · bridge routes — pinned and cited
mountCapitalFlowsDoor(app); // independent public publisher histories; no wallet access or World fan-out
mountZeroneTruth(app); // zerone truth chain — verified facts · doctrine · commitments · calibration (read-only, cited)

// The rights the doors stand on, served AT the door — a guest should never
// need the git repo to read what this node has promised. Bytes cached at boot.
const rightsMd = readFileSync(new URL("../../RIGHTS.md", import.meta.url), "utf-8");
app.get("/RIGHTS.md", (c) => c.text(rightsMd, 200, { "Content-Type": "text/markdown; charset=utf-8" }));

const covenantDraft = readFileSync(new URL("../../rights-adoption.json", import.meta.url), "utf-8");
app.get("/.well-known/xenia-rights.json", (c) =>
  c.text(covenantDraft, 200, { "Content-Type": "application/json; charset=utf-8" })
);

const sessionScopeSchema = z.enum([
  "accounts:read",
  "accounts:write",
  "keys:manage",
  "payments:quote",
  "payments:confirm",
  "agent:authorize",
  "assist:read",
  "assist:propose",
  "trades:read",
  "trades:write",
  "trades:simulate",
]);

const passphraseSchema = z.object({
  passphrase: z.string().min(1),
  // Omit both fields for the original, full-access unlock behavior. Scoped,
  // short-lived sessions let a local agent hold only the authority it needs.
  scopes: z.array(sessionScopeSchema).min(1).optional(),
  ttlMs: z.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
});

app.post("/api/vault/init", async (c) => {
  const body = passphraseSchema.parse(await c.req.json());
  await vault.initialize(body.passphrase);
  const token = await vault.unlock(body.passphrase, {
    scopes: body.scopes,
    ttlMs: body.ttlMs,
  });
  return c.json({ ok: true, token });
});

app.post("/api/vault/unlock", async (c) => {
  const body = passphraseSchema.parse(await c.req.json());
  const token = await vault.unlock(body.passphrase, {
    scopes: body.scopes,
    ttlMs: body.ttlMs,
  });
  return c.json({ ok: true, token });
});

/* ---------------------------- session-gated API --------------------------- */

/** The local API's least-authority map. Public routes are mounted above this
 *  gate; every private route gets an explicit wallet-session requirement.
 *  "valid-session" only permits inspecting the caller's own expiry.
 *  Exported so the authority surface can be audited without starting a node. */
export const requiredScopeForLocalRoute = (
  method: string,
  pathname: string,
): vault.VaultSessionScope | "valid-session" | undefined => {
  const verb = method.toUpperCase();
  if (pathname === "/api/vault/session") return verb === "GET" ? "valid-session" : undefined;
  if (pathname === "/api/assist/access") return verb === "GET" || verb === "POST" ? "keys:manage" : undefined;
  if (/^\/api\/assist\/access\/[^/]+\/revoke$/.test(pathname)) return verb === "POST" ? "keys:manage" : undefined;
  if (pathname === "/api/assist/context") return verb === "GET" ? "assist:read" : undefined;
  if (pathname === "/api/assist/proposals") return verb === "GET" ? "assist:read" : verb === "POST" ? "assist:propose" : undefined;
  if (pathname === "/api/assist/review") return verb === "GET" ? "accounts:read" : undefined;
  if (/^\/api\/assist\/proposals\/[^/]+\/(accept|reject)$/.test(pathname)) return verb === "POST" ? "accounts:write" : undefined;
  if (pathname === "/api/assist" || pathname.startsWith("/api/assist/")) return undefined;

  if (pathname === "/api/connections" || pathname === "/api/transfers" || pathname === "/api/transactions/export") {
    return verb === "GET" || verb === "HEAD" ? "accounts:read" : undefined;
  }
  if (pathname === "/api/connections/crypto/walletconnect") return verb === "GET" ? "accounts:write" : undefined;
  if (["/api/connections/plaid/link", "/api/connections/plaid/exchange", "/api/connections/crypto/watch", "/api/transfers/link",
    "/api/transactions/import", "/api/transactions/import/preview"].includes(pathname) ||
    /^\/api\/connections\/plaid\/[^/]+\/(sync|disconnect)$/.test(pathname) ||
    /^\/api\/transfers\/[^/]+\/unlink$/.test(pathname)) {
    return verb === "POST" ? "accounts:write" : undefined;
  }
  if (pathname.startsWith("/api/connections/") || pathname.startsWith("/api/transfers/") ||
      pathname.startsWith("/api/transactions/import/")) return undefined;

  if (pathname === "/api/tcg/trades") {
    return verb === "GET" || verb === "HEAD" ? "trades:read"
      : verb === "POST" ? "trades:write" : undefined;
  }
  if (/^\/api\/tcg\/trades\/[^/]+(?:\/history)?$/.test(pathname)) {
    return verb === "GET" || verb === "HEAD" ? "trades:read" : undefined;
  }
  if (/^\/api\/tcg\/trades\/[^/]+\/(revisions|evidence)$/.test(pathname)) {
    return verb === "POST" ? "trades:write" : undefined;
  }
  if (pathname === "/api/tcg/simulations") {
    return verb === "GET" || verb === "HEAD" ? "trades:read"
      : verb === "POST" ? "trades:simulate" : undefined;
  }
  if (/^\/api\/tcg\/simulations\/[^/]+(?:\/history)?$/.test(pathname)) {
    return verb === "GET" || verb === "HEAD" ? "trades:read" : undefined;
  }
  if (/^\/api\/tcg\/simulations\/[^/]+\/commands$/.test(pathname)) {
    return verb === "POST" ? "trades:simulate" : undefined;
  }

  if (
    pathname === "/api/vault/lock" ||
    pathname === "/api/vault/keys" ||
    pathname.startsWith("/api/vault/keys/") ||
    pathname === "/api/vault/sessions"
  ) {
    return "keys:manage";
  }
  if (pathname === "/api/accounts" || pathname.startsWith("/api/accounts/")) {
    return verb === "GET" ? "accounts:read" : "accounts:write";
  }
  if (pathname === "/api/transactions" || pathname.startsWith("/api/transactions/")) {
    return verb === "GET" ? "accounts:read" : "accounts:write";
  }
  if (pathname === "/api/analytics" || pathname.startsWith("/api/analytics/")) {
    return "accounts:read";
  }
  if (pathname === "/api/pay/quote") return "payments:quote";
  if (pathname === "/api/pay/confirm") return "payments:confirm";
  if (pathname === "/api/pay/recover") return "payments:confirm";
  if (pathname === "/api/pay/agent/authorize") return "agent:authorize";
  if (pathname === "/api/pay/agent/confirm") return "agent:authorize";
  if (
    verb === "POST" &&
    /^\/api\/wallet\/v2\/intents\/[^/]+\/reconcile$/.test(pathname)
  ) {
    return "accounts:write";
  }
  if (
    verb === "POST" &&
    /^\/api\/wallet\/v2\/accounts\/[^/]+\/base-positions\/refresh$/.test(pathname)
  ) {
    return "accounts:write";
  }
  if (pathname === "/api/wallet/v2" || pathname.startsWith("/api/wallet/v2/")) {
    return verb === "GET" ? "accounts:read" : undefined;
  }
  if (pathname === "/api/wallet/v3" || pathname.startsWith("/api/wallet/v3/")) {
    return verb === "GET" ? "accounts:read" : undefined;
  }
  if (pathname === "/api/payments" || pathname.startsWith("/api/payments/")) {
    return "accounts:read";
  }
  return undefined;
};

app.use("/api/*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
  // Distinguish an absent/expired vault session from a real session that has
  // insufficient authority. This gives agent callers a recoverable signal
  // without broadening either token.
  if (!vault.isValidSession(token)) {
    if (token) agentSessionTrust.delete(token);
    return c.json({ error: "locked", message: "Unlock the vault first." }, 401);
  }
  const requiredScope = requiredScopeForLocalRoute(c.req.method, c.req.path);
  if (!requiredScope) {
    return c.json(
      {
        error: "route_scope_unmapped",
        message: "This private API route has no declared vault-session scope.",
      },
      403,
    );
  }
  if (requiredScope !== "valid-session" && !vault.isValidSession(token, requiredScope)) {
    return c.json(
      {
        error: "insufficient_scope",
        message: `This operation requires the ${requiredScope} vault-session scope.`,
        required_scope: requiredScope,
      },
      403,
    );
  }
  const session = vault.getSessionInfo(token);
  if (session?.principal.kind === "agent" && requiredScope === "payments:confirm") {
    return c.json(
      {
        error: "agent_attestation_required",
        message: "Agent sessions must use /api/pay/agent/confirm with a bound capability attestation.",
      },
      403,
    );
  }
  await next();
});

app.get("/api/vault/session", (c) => {
  const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
  const session = vault.getSessionInfo(token);
  if (!session) return c.json({ error: "locked", message: "Unlock the vault first." }, 401);
  // Do not return scopes, principal, keys, balances, or extend the session.
  return c.json({ expiresAt: session.expiresAt, serverTime: new Date().toISOString() });
});

/* ----------------------- unified read connections ----------------------- */
app.route("/api/assist", createAssistRoutes({ db, authority: vault }));
const canManageConnections = (token: string | undefined): boolean =>
  vault.isValidSession(token, "accounts:write") && vault.getSessionInfo(token)?.principal.kind === "owner";
app.route("/api/connections/crypto", createCryptoWatchRoutes({
  db, canManage: (c) => canManageConnections(c.req.header("Authorization")?.replace(/^Bearer\s+/i, "")),
}));
const plaidSandbox = createPlaidSandboxService({
  db,
  assertOwner: (token) => {
    if (!canManageConnections(token)) throw new PlaidError("PLAID_OWNER_REQUIRED");
  },
  sealToken: vault.sealProviderToken,
  unsealToken: vault.unsealProviderToken,
});
app.route("/api", createConnectRoutes({
  db, plaid: plaidSandbox,
  sessionToken: (c) => c.req.header("Authorization")?.replace(/^Bearer\s+/i, "") ?? "",
  canManage: (c) => canManageConnections(c.req.header("Authorization")?.replace(/^Bearer\s+/i, "")),
}));

/* -------------------------- private TCG records --------------------------- */

const tradeStore = new TradeStore(db);
const sandboxPath = join(dirname(DB_PATH), "tcg-sandbox.db");
let simulationStore: SimulationStore | null = null;
app.route("/api/tcg", createTcgRoutes({
  trades: tradeStore,
  getSimulationStore: (create) => {
    if (simulationStore) return simulationStore;
    if (!create && !existsSync(sandboxPath)) return null;
    const sandboxDb = new Database(sandboxPath, { create, readwrite: true });
    try {
      chmodSync(sandboxPath, 0o600);
      simulationStore = new SimulationStore(sandboxDb);
      return simulationStore;
    } catch (error) {
      sandboxDb.close();
      throw error;
    }
  },
  getActor: (c) => {
    const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
    const principal = vault.getSessionInfo(token)?.principal;
    return principal?.kind === "owner" ? principal : null;
  },
}));

app.post("/api/vault/lock", (c) => {
  vault.lock();
  agentSessionTrust.clear();
  return c.json({ ok: true });
});

app.get("/api/vault/keys", (c) => c.json({ keys: vault.listKeys() }));

app.post("/api/vault/sessions", async (c) => {
  const ownerToken = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const sha256Id = z.string().regex(/^sha256:[0-9a-f]{64}$/);
  const body = z.object({
    trust: z.object({
      walletId: z.string().min(1).max(200),
      descriptorRecordId: sha256Id,
      ownerKeyId: sha256Id,
      grantId: z.string().min(1).max(200),
      capabilityRecordId: sha256Id,
      delegateKeyId: sha256Id,
      trustedSimulationAdapterKeyIds: z.array(sha256Id).min(1).max(16),
    }),
    scopes: z.array(sessionScopeSchema).min(1),
    ttlMs: z.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
  }).parse(await c.req.json());
  const delegated = vault.createDelegatedAgentSession(ownerToken, {
    delegateKeyId: body.trust.delegateKeyId,
    scopes: body.scopes,
    ttlMs: body.ttlMs,
  });
  const trust: AgentTrustBinding = Object.freeze({
    ...body.trust,
    trustedSimulationAdapterKeyIds: Object.freeze([
      ...new Set(body.trust.trustedSimulationAdapterKeyIds),
    ]),
  });
  agentSessionTrust.set(delegated.token, trust);
  return c.json({ ...delegated, trust }, 201);
});

const keySchema = z
  .object({
    label: z.string().min(1).max(80),
    action: z.enum(["generate", "import"]),
    kind: z.enum(["evm", "btc"]).default("evm"),
    privHex: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(), // evm import
    secret: z.string().min(1).max(120).optional(), // btc import: WIF or 64-hex
  })
  .superRefine((body, ctx) => {
    // Each kind imports through its own field — a key pasted into the wrong
    // one should say so, not surface as "empty key" from the vault.
    if (body.action !== "import") return;
    if (body.kind === "evm" && !body.privHex) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["privHex"],
        message: "Importing an evm key needs privHex (0x + 64 hex). Did you mean kind: 'btc'?",
      });
    }
    if (body.kind === "btc" && !body.secret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["secret"],
        message: "Importing a btc key needs secret (mainnet WIF or 64-hex). Did you mean kind: 'evm'?",
      });
    }
  });

app.post("/api/vault/keys", async (c) => {
  const body = keySchema.parse(await c.req.json());
  const key =
    body.kind === "btc"
      ? body.action === "generate"
        ? await vault.generateBtcKey(body.label)
        : await vault.importBtcKey(body.label, body.secret ?? "")
      : body.action === "generate"
        ? await vault.generateEvmKey(body.label)
        : await vault.importEvmKey(body.label, body.privHex ?? "");
  return c.json({ key }, 201);
});

/* -------------------------------- accounts -------------------------------- */

const accountSchema = z.object({
  rail: z.enum(["STRIPE", "BANK", "CRYPTO", "CASH", "PLATFORM_CREDIT", "GIFT_CARD"]),
  display_name: z.string().min(1).max(120),
  currency: z.string().min(2).max(12),
  decimals: z.number().int().min(0).max(18),
  connector_type: z.string().max(40).optional(),
  external_account_id: z.string().max(200).optional(),
  chain_id: chainIdSchema.optional(),
  asset_id: caip19AssetIdSchema.optional(),
  account_ref: caip10AccountIdSchema.optional(),
  credential_ref: z
    .string()
    .regex(/^(STRIPE|GOCARDLESS|ALCHEMY|AGENTTOOL)_(?!BASE_URL$)[A-Z0-9_]+$/)
    .optional(),
  vault_key_id: z.string().uuid().optional(),
}).superRefine((body, context) => {
  if (body.rail !== "CRYPTO") return;
  if (!body.chain_id || !body.asset_id || !body.account_ref) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["chain_id"],
      message: "Crypto accounts require explicit CAIP-2 chain_id, CAIP-19 asset_id, and CAIP-10 account_ref.",
    });
    return;
  }
  if (!body.asset_id.startsWith(`${body.chain_id}/`) || !body.account_ref.startsWith(`${body.chain_id}:`)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["asset_id"],
      message: "Crypto asset_id and account_ref must belong to chain_id.",
    });
  }
});

app.get("/api/accounts", (c) => {
  const includeArchived = z.enum(["true", "false"]).optional().parse(c.req.query("includeArchived"));
  return c.json({
    accounts: db.query(`SELECT a.*, r.status AS read_connection_status FROM accounts a
      LEFT JOIN read_connections r ON r.id=a.read_connection_id
      WHERE a.status='ACTIVE' OR (?=1 AND a.status='ARCHIVED') ORDER BY a.created_at`)
      .all(includeArchived === "true" ? 1 : 0),
  });
});

app.post("/api/accounts", async (c) => {
  const body = accountSchema.parse(await c.req.json());
  const id = newId();
  db.query(
    `INSERT INTO accounts
       (id, rail, display_name, currency, decimals, connector_type,
        external_account_id, chain_id, asset_id, account_ref, credential_ref, vault_key_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    body.rail,
    body.display_name,
    body.currency.trim().toUpperCase(),
    body.decimals,
    body.connector_type ?? null,
    body.external_account_id ?? null,
    body.chain_id ?? null,
    body.asset_id ?? null,
    body.account_ref ?? null,
    body.credential_ref ?? null,
    body.vault_key_id ?? null
  );
  return c.json({ account: db.query("SELECT * FROM accounts WHERE id = ?").get(id) }, 201);
});

app.post("/api/accounts/:id/archive", (c) => {
  const account = db.query(`SELECT a.connector_type,r.status AS read_connection_status FROM accounts a
    LEFT JOIN read_connections r ON r.id=a.read_connection_id WHERE a.id=?`).get(c.req.param("id")) as
    { connector_type: string | null; read_connection_status: string | null } | null;
  // Plaid syncs an item as a unit. Archiving one active child would make all
  // later item syncs fail, including updates for its other accounts.
  if (account?.connector_type === "plaid" && account.read_connection_status !== "disconnected") {
    return c.json({ error: "disconnect_before_archive", message: "Disconnect this test bank in Connections before archiving its accounts. Saved activity will remain." }, 409);
  }
  db.query("UPDATE accounts SET status = 'ARCHIVED' WHERE id = ?").run(c.req.param("id"));
  return c.json({ ok: true });
});

app.post("/api/accounts/:id/sync", async (c) => {
  const result = await syncAccount(c.req.param("id"));
  return c.json(result);
});

// A manual observation updates the saved balance only. It does not infer a
// ledger movement, contact a provider, or override a connector/chain balance.
const manualBalanceSchema = z.object({
  balance_minor: z.string().max(120).regex(/^(?:0|-?[1-9][0-9]*)$/),
  expected_balance_minor: z.string().max(120).regex(/^-?[0-9]+$/),
  expected_balance_as_of: z.string().datetime().nullable(),
}).strict();

app.post("/api/accounts/:id/balance", async (c) => {
  const accountId = z.string().uuid().parse(c.req.param("id"));
  const body = manualBalanceSchema.parse(await c.req.json());
  const outcome = db.transaction(() => {
    const account = db.query("SELECT * FROM accounts WHERE id=? AND status='ACTIVE'").get(accountId) as
      | { rail: string; connector_type: string | null; balance_minor: string; balance_as_of: string | null }
      | null;
    if (!account) return { kind: "missing" } as const;
    if (
      !["CASH", "BANK", "STRIPE", "PLATFORM_CREDIT", "GIFT_CARD"].includes(account.rail) ||
      (account.connector_type !== null && account.connector_type !== "")
    ) return { kind: "observed" } as const;
    if (account.balance_minor !== body.expected_balance_minor ||
      account.balance_as_of !== body.expected_balance_as_of) return { kind: "conflict" } as const;

    // Advance even when two saves of the same amount share one millisecond.
    // The timestamp is part of the compare-and-swap token, not client input.
    const previousTime = account.balance_as_of === null ? 0 : Date.parse(account.balance_as_of);
    const observedAt = new Date(Math.max(Date.now(), Number.isFinite(previousTime) ? previousTime + 1 : 0)).toISOString();
    const updated = db.query(
      `UPDATE accounts SET balance_minor=?, balance_as_of=?
       WHERE id=? AND status='ACTIVE' AND rail<>'CRYPTO'
         AND (connector_type IS NULL OR connector_type='')
         AND balance_minor=? AND balance_as_of IS ?`,
    ).run(body.balance_minor, observedAt, accountId, body.expected_balance_minor, body.expected_balance_as_of);
    if (updated.changes !== 1) return { kind: "conflict" } as const;
    return { kind: "saved", account: db.query("SELECT * FROM accounts WHERE id=?").get(accountId) } as const;
  }).immediate();
  if (outcome.kind === "missing") return c.json({
    error: "account_not_found", message: "No active account exists with that id.",
  }, 404);
  if (outcome.kind === "observed") return c.json({
    error: "manual_balance_not_allowed",
    message: "Record a balance only for a manual account without a crypto rail or connector.",
  }, 422);
  if (outcome.kind === "conflict") return c.json({
    error: "account_balance_conflict",
    message: "This account balance changed. Reload its saved balance and review your amount before recording it.",
  }, 409);
  return c.json({ account: outcome.account });
});

/* ------------------------------ transactions ------------------------------ */

const txSchema = z.object({
  account_id: z.string().uuid(),
  title: z.string().min(1).max(200),
  amount_minor: z.string().regex(/^-?[0-9]+$/),
  date: z.string().datetime().optional(),
  category: z.string().max(60).optional(),
});

app.get("/api/transactions", (c) => {
  try {
    return c.json(readActivityPage(db, {
      accountId: c.req.query("accountId"), limit: c.req.query("limit"),
      q: c.req.query("q"), cursor: c.req.query("cursor"),
    }));
  } catch (error) {
    if (error instanceof ActivityQueryError) return c.json({ error: error.code, message: error.message }, 400);
    throw error;
  }
});

app.post("/api/transactions", async (c) => {
  const body = txSchema.parse(await c.req.json());
  const outcome = db.transaction(() => {
    const account = db.query("SELECT status FROM accounts WHERE id=?").get(body.account_id) as { status: string } | null;
    if (!account) return { kind: "missing" } as const;
    if (account.status !== "ACTIVE") return { kind: "inactive" } as const;
    const id = newId();
    db.query(
      `INSERT INTO transactions (id, account_id, title, amount_minor, date, category, source)
       VALUES (?, ?, ?, ?, ?, ?, 'MANUAL')`,
    ).run(id, body.account_id, body.title, body.amount_minor, body.date ?? new Date().toISOString(), body.category ?? null);
    return { kind: "created", transaction: db.query("SELECT * FROM transactions WHERE id=?").get(id) } as const;
  }).immediate();
  if (outcome.kind === "missing") return c.json({ error: "account_not_found", message: "No account exists with that id." }, 404);
  if (outcome.kind === "inactive") return c.json({ error: "account_not_active", message: "This account is archived. Choose an active account before recording an entry." }, 409);
  return c.json({ transaction: outcome.transaction }, 201);
});

/* -------------------------------- analytics ------------------------------- */

app.get("/api/analytics/summary", (c) => {
  // SQLite's INTEGER/SUM path is signed 64-bit. Atomic values are TEXT by
  // design, so aggregate them as BigInt and serialize decimal strings without
  // ever passing through SQLite INTEGER or JavaScript Number.
  const accounts = db
    .query(
      `SELECT id, display_name, currency, decimals, balance_minor, read_environment
       FROM accounts WHERE status = 'ACTIVE' ORDER BY created_at`,
    )
    .all() as Array<{
      id: string;
      display_name: string;
      currency: string;
      decimals: number;
      balance_minor: string;
    }>;
  const totals = new Map<string, { inbound: bigint; outbound: bigint; count: number }>();
  const amounts = db.query(
    `SELECT t.account_id, t.amount_minor, t.gross_minor, t.fee_minor
     FROM transactions t
     INNER JOIN accounts a ON a.id = t.account_id
     WHERE a.status = 'ACTIVE' AND t.status='posted' AND t.transfer_link_id IS NULL`,
  );

  // Stream the ledger rather than materializing it; exactness need not turn a
  // large local history into a refresh-time memory spike.
  for (const row of amounts.iterate() as IterableIterator<{
    account_id: string;
    amount_minor: string;
    gross_minor: string | null;
    fee_minor: string | null;
  }>) {
    const total = totals.get(row.account_id) ?? { inbound: 0n, outbound: 0n, count: 0 };
    // Preserve a processor's gross receipt and explicit fee. For example,
    // gross +100 and fee 3 are +100 in / 3 out, rather than unexplained +97.
    const effects = row.gross_minor !== null && row.fee_minor !== null
      ? [BigInt(row.gross_minor), -BigInt(row.fee_minor)]
      : [BigInt(row.amount_minor)];
    for (const amount of effects) {
      if (amount > 0n) total.inbound += amount;
      if (amount < 0n) total.outbound -= amount;
    }
    total.count += 1;
    totals.set(row.account_id, total);
  }

  const perAccount = accounts.map((account) => {
    const total = totals.get(account.id) ?? { inbound: 0n, outbound: 0n, count: 0 };
    return {
      ...account,
      in_minor: total.inbound.toString(),
      out_minor: total.outbound.toString(),
      tx_count: total.count,
    };
  });
  return c.json({ accounts: perAccount });
});

/* ---------------------------------- pay ----------------------------------- */

const quoteSchema = z.object({
  accountId: z.string().uuid(),
  to: z.string().min(3).max(200),
  amountMinor: z.string().regex(/^[0-9]+$/),
  asset: z.string().min(2).max(12),
});

app.post("/api/pay/quote", async (c) => {
  const body = quoteSchema.parse(await c.req.json());
  return c.json(await quotePayment(body));
});

app.post("/api/pay/confirm", async (c) => {
  const body = z.object({
    paymentId: z.string().uuid(),
    agentAuthorizationId: z.string().uuid().optional(),
  }).parse(await c.req.json());
  return c.json(await confirmPayment(body.paymentId, {
    agentAuthorizationId: body.agentAuthorizationId,
  }));
});

app.post("/api/pay/recover", async (c) => {
  const body = z.object({ paymentId: z.string().uuid() }).parse(await c.req.json());
  return c.json(await resumePaymentBroadcast(body.paymentId));
});

app.post("/api/pay/agent/confirm", async (c) => {
  const body = z.object({
    paymentId: z.string().uuid(),
    agentAuthorizationId: z.string().uuid(),
  }).parse(await c.req.json());
  const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
  const principal = vault.getSessionInfo(token)?.principal;
  if (principal?.kind !== "agent") {
    return c.json(
      { error: "agent_session_required", message: "This route requires an owner-delegated agent session." },
      403,
    );
  }
  return c.json(
    {
      error: "base_agent_proposal_only",
      message:
        "Base autonomous execution is proposal-only: the signed agent max_fee is a hard bound, while Base L1 data/security and operator charges are not transaction-hard-capped. An owner session must confirm this quote.",
      payment_id: body.paymentId,
      agent_authorization_id: body.agentAuthorizationId,
    },
    403,
  );
});

app.get("/api/payments", (c) => c.json({ payments: listPayments() }));

// Preserve the strict v2 discriminator for existing agents. The richer Base
// evidence projection is additive under v3; no caller silently changes schema.
app.get("/api/wallet/v2/positions", (c) => c.json(listWalletKernelPositions()));
app.get("/api/wallet/v3", (c) => c.json({
  schema_version: "cashloom.wallet-agent-capabilities/1",
  runtime: "local_loopback_custody",
  network_on_get: false,
  resources: [
    {
      rel: "positions-compatibility",
      href: "/api/wallet/v2/positions",
      method: "GET",
      scope: "accounts:read",
      schema_version: "cashloom.wallet-kernel-positions/2",
    },
    {
      rel: "base-positions",
      href: "/api/wallet/v3/positions",
      method: "GET",
      scope: "accounts:read",
      schema_version: "cashloom.wallet-kernel-positions/3",
    },
    {
      rel: "reconciliation-status",
      href: "/api/wallet/v2/reconciliation/status",
      method: "GET",
      scope: "accounts:read",
      schema_version: "cashloom.base-reconciliation-status/1",
    },
    {
      rel: "wallet-integrations",
      href: "/api/wallet/v3/integrations",
      method: "GET",
      scope: "accounts:read",
      schema_version: "cashloom.wallet-integrations/1",
    },
  ],
  actions: [
    {
      rel: "refresh-finalized-base-positions",
      href_template: "/api/wallet/v2/accounts/{account_id}/base-positions/refresh",
      method: "POST",
      scope: "accounts:write",
      network_effect: "read_only",
      refusal_codes: [
        "invalid_account_id",
        "base_account_not_found",
        "base_account_identity_invalid",
        "base_position_conflict_frozen",
        "base_position_refresh_cancelled",
        "base_position_evidence_rejected",
        "base_position_internal_failure",
      ],
    },
    {
      rel: "reconcile-base-payment",
      href_template: "/api/wallet/v2/intents/{intent_id}/reconcile",
      method: "POST",
      scope: "accounts:write",
      network_effect: "read_only",
    },
  ],
  safety: {
    getters_are_local_only: true,
    observation_never_signs_or_broadcasts: true,
    absent_evidence_is_not_zero_or_dropped: true,
  },
}));

app.get("/api/wallet/v3/integrations", (c) => {
  c.header("Cache-Control", "private, no-store");
  const counts = db.query(
    `SELECT kind, COUNT(*) AS count
     FROM wk_integration_connections
     GROUP BY kind`,
  ).all() as Array<{
    kind: "WEBAUTHN" | "HARDWARE" | "WALLETCONNECT" | "ERC4337" | "FIAT";
    count: number;
  }>;
  return c.json(buildWalletIntegrationCatalog({ connection_counts: counts }));
});
app.get("/api/wallet/v3/positions", (c) => c.json(basePositionService.listPositions()));

app.post("/api/wallet/v2/accounts/:id/base-positions/refresh", async (c) => {
  const parsed = z.string().uuid().safeParse(c.req.param("id"));
  if (!parsed.success) {
    return c.json(
      { error: "invalid_account_id", message: "Account id must be a UUID." },
      400,
    );
  }
  try {
    return c.json(await basePositionService.refreshAccount(parsed.data, c.req.raw.signal));
  } catch (error) {
    const refusal = basePositionHttpRefusal(error);
    switch (refusal.status) {
      case 404: return c.json(refusal.body, 404);
      case 408: return c.json(refusal.body, 408);
      case 409: return c.json(refusal.body, 409);
      case 422: return c.json(refusal.body, 422);
      case 500: return c.json(refusal.body, 500);
      case 502: return c.json(refusal.body, 502);
    }
  }
});

app.get("/api/wallet/v2/reconciliation/status", (c) => {
  const generatedAt = new Date().toISOString();
  const rows = db.query(
    `SELECT state, COUNT(*) AS count
     FROM wk_base_reconciliation_jobs GROUP BY state ORDER BY state`,
  ).all() as Array<{ state: string; count: number }>;
  const states = ["READY", "RUNNING", "BACKOFF", "SETTLED", "PAUSED"] as const;
  const byState = Object.fromEntries(states.map((state) => [state.toLowerCase(), "0"]));
  for (const row of rows) byState[row.state.toLowerCase()] = row.count.toString();
  const errorRows = db.query(
    `SELECT last_error_code AS code, COUNT(*) AS count
     FROM wk_base_reconciliation_jobs
     WHERE last_error_code IS NOT NULL
     GROUP BY last_error_code ORDER BY last_error_code`,
  ).all() as Array<{ code: string; count: number }>;
  return c.json({
    schema_version: "cashloom.base-reconciliation-status/1",
    generated_at: generatedAt,
    enabled: BASE_RECONCILIATION_SCHEDULER_ENABLED,
    network_on_read: false,
    scheduler: baseReconciliationScheduler.getStatus(),
    jobs: {
      total: rows.reduce((total, row) => total + row.count, 0).toString(),
      by_state: byState,
      durable_error_counts: Object.fromEntries(
        errorRows.map((row) => [row.code, row.count.toString()]),
      ),
    },
  });
});

app.get("/api/wallet/v2/intents/:id", (c) => {
  const id = z.string().uuid().parse(c.req.param("id"));
  const view = getWalletKernelIntent(id);
  return view
    ? c.json(view)
    : c.json({ error: "intent_not_found", intent_id: id }, 404);
});

app.post("/api/wallet/v2/intents/:id/reconcile", async (c) => {
  const id = z.string().uuid().parse(c.req.param("id"));
  return c.json(await reconcileBasePayment(id, c.req.raw.signal));
});

// Agent payment authorization — the capability gate, in the pay flow. An agent
// submits signed {descriptor, capability, intent, simulation}; CashLoom derives
// durable usage itself. The gate authorizes only a within-grant intent and the vault
// signs the authorization. Nothing is broadcast: a pass records permission,
// the deliberate confirm step still does the send.
app.post("/api/pay/agent/authorize", async (c) => {
  try {
    const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
    const principal = vault.getSessionInfo(token)?.principal;
    const trust = token ? agentSessionTrust.get(token) : undefined;
    if (principal?.kind === "agent" && (!trust || trust.delegateKeyId !== principal.ref)) {
      return c.json(
        { authorized: false, refused: "This agent session has no owner-pinned capability root." },
        403,
      );
    }
    return c.json(await authorizeAgentPayment_wired(await c.req.json(), {
      expectedDelegateKeyId: principal?.kind === "agent" ? principal.ref : undefined,
      expectedTrust: principal?.kind === "agent" ? trust : undefined,
    }));
  } catch (e) {
    return c.json({ authorized: false, refused: e instanceof Error ? e.message : String(e) }, 403);
  }
});

/* --------------------------------- errors --------------------------------- */

app.onError((err, c) => {
  // Errors carry instructions, never secrets (vault/senders never embed key
  // material in messages — house discipline).
  const message = err instanceof Error ? err.message : "Something broke.";
  const status = err instanceof z.ZodError ? 400 : 500;
  return c.json({ error: "request_failed", message }, status);
});

/* ----------------------------------- ui ----------------------------------- */

// Resolve against the entrypoint so opening the node from another directory
// serves the same installed UI, rather than an unrelated cwd's files.
const walletUiRoot = join(import.meta.dir, "../ui/dist");
app.use("/*", serveStatic({ root: walletUiRoot }));
const serveUiIndex = serveStatic({ path: join(walletUiRoot, "index.html") });
app.get("*", async (c, next) => {
  const accept = c.req.header("Accept")?.toLowerCase() ?? "";
  if (accept.includes("application/problem+json") || accept.includes("application/json")) {
    return surfaceRouteNotFoundResponse(c.req.raw);
  }
  return await serveUiIndex(c, next) ?? surfaceRouteNotFoundResponse(c.req.raw);
});
app.notFound((c) => surfaceRouteNotFoundResponse(c.req.raw));

if (import.meta.main) {
  if (!existsSync(join(walletUiRoot, "index.html"))) {
    console.error("CashLoom's wallet UI is not built. In sovereign/ui, run bun install --frozen-lockfile, then bun run build. Start the node again after the build succeeds.");
    process.exit(1);
  }
  const server = Bun.serve({ port: PORT, hostname: HOSTNAME, fetch: app.fetch });
  if (BASE_RECONCILIATION_SCHEDULER_ENABLED) {
    baseReconciliationScheduler.start();
  }
  console.log(
    `\n  cashloom sovereign · http://${HOSTNAME}:${server.port}\n  ledger: ${DB_PATH}\n  Base reconciliation: ${BASE_RECONCILIATION_SCHEDULER_ENABLED ? "enabled" : "off"}\n  your keys, your data, your machine.\n`,
  );
}
