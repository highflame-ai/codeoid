/**
 * Codeoid daemon — Bun WebSocket server + frontend plugin host.
 *
 * Production-grade patterns:
 *   - Graceful shutdown with cleanup registry
 *   - Session resume from transcript on startup
 *   - Frontend plugin architecture (Telegram, Web UI)
 *   - ZeroID JWT verification on every connection
 */

import { SANDBOX_MCP_PATH } from "./sandbox/request-directory.js";
import { createSecretStore } from "./credentials/store.js";
import type { SandboxRegistry } from "./sandbox/registry.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { ZeroIdVerifier, type AuthConfig } from "./auth.js";
import type { TokenVerifier } from "./verifier.js";
import {
  LOCAL_ACCOUNT_ID,
  LOCAL_PROJECT_ID,
  LocalVerifier,
  removeLocalTokenFile,
  writeLocalTokenFile,
} from "./local-auth.js";
import { SecretService } from "./secrets/service.js";
import { SessionManager } from "./session-manager.js";
import { Store } from "./store.js";
import { TranscriptStore } from "./transcript.js";
import { RateLimiter } from "./rate-limit.js";
import { ShutdownManager } from "./shutdown.js";
import { AgentIdentityManager } from "./agent-identity.js";
import { OAuthHandler, type OAuthConfig } from "./oauth.js";
import { GoogleOAuthProvider } from "./identity-provider.js";
import {
  createMemory,
  workspaceIdFromPath,
  MemoryMcpHttp,

  MEMORY_MCP_PATH,
  type MemoryEngine,
} from "./memory/index.js";
import { defaultSpillDir, pruneSpill } from "./compress/spill.js";
import { BLACKBOARD_MCP_PATH } from "./blackboard/mcp-http.js";
import { CONTROL_MCP_PATH, ControlMcpHttp } from "./mcp/control-http.js";
import { ControlTokenVerifier, McpOAuthServer, McpOAuthStore } from "./mcp/oauth-server.js";
import { handleRoutineFire, matchFirePath } from "./routines/http.js";
import { McpRegistry } from "./mcp/registry.js";
import { McpHub } from "./mcp/hub.js";
import { MCP_OAUTH_CALLBACK_PATH, McpOAuth, mcpOAuthBindingCookieName } from "./mcp/oauth.js";
import { redact } from "./auth/backend-login.js";
import { importClaudeMcpServers } from "./mcp/import-claude.js";
import { isLoopbackAddress, MCP_PROXY_PATH_PREFIX, McpProxy } from "./mcp/proxy.js";
import {
  type CompressionRegistry,
  createRegistry,
} from "./compress/index.js";
import { createHookBus } from "./hooks/bus.js";
import { stopOpencodeServers } from "./providers/opencode/server.js";
import type { CodeoidConfig, McpControlConfig } from "../config.js";
import { CAPABILITIES, PROTOCOL_VERSION, type AuthContext, type DaemonMessage } from "../protocol/types.js";
import { FederationHub, linkAuthRefusal } from "./federation/hub.js";
import { FederationSatellite } from "./federation/satellite.js";
import { SatelliteHost } from "./federation/satellite-host.js";
import { MachineTokenSource } from "./federation/machine-token.js";
import { parseAuthMsg, parseClientMessage } from "@highflame/codeoid-protocol/schemas";
import type { AttachedClient } from "./session.js";
import type { Frontend, FrontendContext } from "../frontends/types.js";
import { loadShellParser } from "./shell/parse.js";
import type { Server } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Capabilities THIS daemon advertises on `auth.ok`. Grow this list as
 * capability-gated behaviour lands; clients feature-detect on it instead of
 * version-sniffing.
 */
const SERVER_CAPABILITIES: string[] = [
  CAPABILITIES.CHUNKED_REPLAY,
  CAPABILITIES.SEQ_RESUME,
  CAPABILITIES.SEND_IDEMPOTENCY,
  CAPABILITIES.UI_DIALOGS,
  CAPABILITIES.DYNAMIC_COMMANDS,
  CAPABILITIES.BLACKBOARD,
  CAPABILITIES.FLEET_BOARD,
];

/**
 * Per-connection state carried on `ws.data`. Defined once and cast against in
 * every websocket handler so the shape can't drift between them; `drainWaiters`
 * backs the scrollback-replay backpressure pacing (#84).
 */
type SocketData = {
  clientId: string;
  authenticated: boolean;
  auth: AuthContext | null;
  /**
   * The verified bearer token, kept for the connection's lifetime so flows
   * that need the caller as an RFC 8693 delegation SUBJECT (owner →
   * conductor token exchange) can present it. In-memory only — never
   * logged, never persisted, dies with the socket.
   */
  rawToken?: string;
  authTimer?: ReturnType<typeof setTimeout>;
  drainWaiters?: Array<() => void>;
  /** Protocol version the client declared on its auth frame (absent = legacy client). */
  protocolVersion?: number;
  /** Capabilities the client declared on its auth frame (absent = legacy client). */
  capabilities?: string[];
  /** Set by the close handler — an auth still verifying must not register a dead socket. */
  closed?: boolean;
  /** `"federation"` for `/federation` satellite links; `"client"` (default) for normal clients. */
  kind?: "client" | "federation";
};

// ── Token-proxy guards ──────────────────────────────────────────────────────
// The /oauth2/token proxy is unauthenticated (pre-auth exchange), so cap body
// size, restrict content types, and rate-limit per source IP so it can't be
// abused as an anonymizing amplifier against the ZeroID issuer.
/** Connection idle timeout (Bun.serve `idleTimeout`, seconds). */
const IDLE_TIMEOUT_SECONDS = 10;

const PROXY_RATE_MAX = 30;
const PROXY_RATE_WINDOW_MS = 60_000;
const PROXY_BODY_MAX_BYTES = 8 * 1024;
const proxyHits = new Map<string, number[]>();
/** Entries whose newest hit fell out of the window are dead weight — sweep
 * them so a scan from many source IPs (this is a PRE-AUTH endpoint) can't
 * grow the map without bound. O(map) but bounded by the sweep itself. */
function sweepProxyHits(now: number): void {
  for (const [ip, hits] of proxyHits) {
    const newest = hits[hits.length - 1];
    if (newest === undefined || now - newest >= PROXY_RATE_WINDOW_MS) {
      proxyHits.delete(ip);
    }
  }
}
function proxyRateOk(ip: string): boolean {
  const now = Date.now();
  sweepProxyHits(now);
  const arr = (proxyHits.get(ip) ?? []).filter((t) => now - t < PROXY_RATE_WINDOW_MS);
  if (arr.length >= PROXY_RATE_MAX) {
    proxyHits.set(ip, arr);
    return false;
  }
  arr.push(now);
  proxyHits.set(ip, arr);
  return true;
}

/**
 * Local mode (`codeoid start --local`) — see ./local-auth.ts for the full
 * rationale and for what this posture gives up. Presence of this field is the
 * ONE switch that selects the degraded issuer; everything downstream of the
 * verifier is unchanged.
 */
export interface LocalModeConfig {
  /** The single bearer token this daemon accepts. Minted per boot. */
  token: string;
  /**
   * Where to publish the token for local clients (0600). Written on `start()`,
   * removed on shutdown — so the file's presence means "a local-mode daemon is
   * running here", which is what lets `codeoid tui` self-configure. Omit to
   * skip publication (the operator hands the token over some other way).
   */
  tokenFile?: string;
}

export interface DaemonConfig {
  port: number;
  host: string;
  dbPath: string;
  transcriptDir: string;
  auth: AuthConfig;
  /**
   * When set, the daemon authenticates with a locally-minted token instead of
   * ZeroID: no account, no login, no network. Mutually exclusive with the
   * ZeroID path in practice — `auth` is still required (and still used for the
   * ZeroID base URL by non-auth call sites), but no token is ever verified
   * against it while this is present.
   */
  localMode?: LocalModeConfig;
  oauth?: OAuthConfig;
  agentIdentity?: {
    accountId: string;
    projectId: string;
    /** ZeroID registrar key (zid_sk_*) authenticating agent registration. */
    registrarKey?: string;
    /** RFC3339 expiry of the identity `registrarKey` belongs to — every child
     *  identity is capped to it, so none outlives the sandbox (forge#110). */
    identityExpiresAt?: string;
  };
  /** Memory config — when present, episodes are stored and recall() is exposed to Claude. */
  memory?: {
    /** Absolute path to the episode database. */
    dbPath: string;
    /** HuggingFace embedding model (default: Xenova/bge-small-en-v1.5). */
    model?: string;
    /** Weight cache directory (default: ~/.codeoid/models). */
    modelCacheDir?: string;
    /** Embedding toggle + windows per episode (default: on, 8). */
    embeddings?: { enabled: boolean; maxWindows: number };
  };
  /**
   * Full parsed CodeoidConfig — wired through to Session so the compression
   * subsystem (Layer B) can consult toggles and rule exclusions.
   */
  fullConfig?: CodeoidConfig;
  /**
   * The data-dir locks `codeoid start` took for this daemon (data-lock.ts),
   * released on shutdown, after everything else. Absent for an embedder or a
   * test, which takes none.
   */
  dataLock?: { release(): void; signalsHandled?(): void; onLost?(fn: (path: string) => void): void };
  /**
   * Outward control-plane MCP endpoint (`/mcp/control`, docs/mcp-control.md).
   * Absent or `enabled: false` = not mounted (the path 404s).
   */
  mcpControl?: McpControlConfig;
  /**
   * The OS sandbox providers sessions run their commands in (#448).
   * `codeoid start` passes the daemon's; absent (tests, embedders) =
   * sessions aren't sandboxed and carry no `sandbox` in their info.
   */
  sandboxRegistry?: SandboxRegistry;
  /**
   * Where the keys for secret handling live (docs/secrets-and-memory-design.md
   * §2): `codeoid start` passes the config dir, so what sessions store is
   * scrubbed. Absent (tests, embedders): stored as it came.
   */
  secretsConfigDir?: string;
}

interface AuthenticatedSocket {
  ws: WebSocket;
  clientId: string;
  auth: AuthContext;
}

export class DaemonServer {
  #config: DaemonConfig;
  #store: Store;
  #transcriptStore: TranscriptStore;
  #manager: SessionManager;
  #shutdown: ShutdownManager;
  #memory: MemoryEngine | null = null;
  #memoryMcp: MemoryMcpHttp | null = null;
  #mcpRegistry: McpRegistry | null = null;
  #mcpHub: McpHub | null = null;
  /** Secret handling for what sessions store and what the hub hands back (docs/secrets-and-memory-design.md §2). */
  #secretService?: SecretService;
  #mcpProxy: McpProxy | null = null;
  #bunServer: ReturnType<typeof Bun.serve> | null = null;
  /** Boot recovery done: until then every request is answered 503 (`start`). */
  #ready = false;
  /** Capabilities advertised on auth.ok — SERVER_CAPABILITIES plus PUSH when a
   *  push transport is configured, so clients can feature-detect push support. */
  #advertisedCapabilities: string[];
  #sockets = new Map<string, AuthenticatedSocket>();
  #frontends: Frontend[] = [];
  #httpHandlers: Array<(req: IncomingMessage, res: ServerResponse) => boolean> = [];
  #oauthHandler: OAuthHandler | null = null;
  /** The one function that turns a bearer token into an AuthContext. */
  #verifier: TokenVerifier;
  /** `/mcp/control` — null unless `mcpControl.enabled`. */
  #controlMcp: ControlMcpHttp | null = null;
  #mcpOAuth: McpOAuthServer | null = null;
  /** `mcpControl.oauth.clientIpHeader`: where a local proxy puts the caller's address. */
  #mcpOAuthIpHeader: string | undefined;
  /** Federation hub — null unless ZeroID mode + `federation.role === "hub"`. */
  #federationHub: FederationHub | null = null;

  get federationHub(): FederationHub | null {
    return this.#federationHub;
  }

  /** Federation satellite link — null unless ZeroID mode + `federation.role === "satellite"`. */
  #federationSatellite: FederationSatellite | null = null;
  #satelliteHost: SatelliteHost | null = null;

  get federationSatellite(): FederationSatellite | null {
    return this.#federationSatellite;
  }

  constructor(config: DaemonConfig) {
    this.#config = config;
    // Advertise the capability matching the token type this transport needs:
    // `expo` wants Expo push tokens (PUSH); `native`/`relay` send via APNs/FCM
    // and want native device tokens (PUSH_NATIVE). `none` advertises neither.
    const transport = config.fullConfig?.push?.transport ?? "none";
    const pushCapability =
      transport === "expo"
        ? CAPABILITIES.PUSH
        : transport === "native" || transport === "relay"
          ? CAPABILITIES.PUSH_NATIVE
          : null;
    this.#advertisedCapabilities = pushCapability
      ? [...SERVER_CAPABILITIES, pushCapability]
      : SERVER_CAPABILITIES;
    this.#store = new Store(config.dbPath);
    this.#transcriptStore = new TranscriptStore(config.transcriptDir);
    this.#shutdown = new ShutdownManager();

    // Federation requires ZeroID mode (§13.1): local mode cannot act as a
    // hub or satellite, refused once at construction.
    const fed = config.fullConfig?.federation;
    if (config.localMode && fed && (fed.role === "hub" || fed.role === "satellite" || fed.upstream)) {
      throw new Error(
        "Federation requires ZeroID auth (run `codeoid login` and start without `--local`). " +
        "Local mode cannot act as a federation hub or satellite (docs/federation-design.md §13.1).",
      );
    }

    // The auth posture is chosen exactly once, here. Every enforcement site
    // downstream reads the resulting AuthContext and never learns which issuer
    // produced it (see ./verifier.ts — REVIEW INVARIANT).
    if (config.localMode) {
      this.#verifier = new LocalVerifier(config.localMode.token);
      // Loud and unmissable. The failure this guards against is demonstrating
      // an identity-first control plane in the mode that has no identity.
      console.warn("[codeoid] ┌──────────────────────────────────────────────────────────────┐");
      console.warn("[codeoid] │  LOCAL MODE — no ZeroID, no verified identity                │");
      console.warn("[codeoid] │  Principal is self-asserted; agent identity, delegation,     │");
      console.warn("[codeoid] │  revocation and cryptographic attribution are OFF.           │");
      console.warn("[codeoid] │  For real identities: codeoid login  (docs/local-mode.md)    │");
      console.warn("[codeoid] └──────────────────────────────────────────────────────────────┘");
    } else {
      // Bound to a local so the issuer read needs no cast — a `as ZeroIdVerifier`
      // here would keep compiling if these branches were ever reordered.
      const zeroid = new ZeroIdVerifier(config.auth);
      this.#verifier = zeroid;
      console.log(`[codeoid] auth: ZeroID (issuer ${zeroid.issuer})`);
    }

    // Google OAuth mints tokens by exchanging at the ZeroID token endpoint, so
    // it is meaningless (and would reach the network) under local mode.
    if (config.oauth && !config.localMode) {
      const idp = new GoogleOAuthProvider({
        clientId: config.oauth.googleClientId,
        clientSecret: config.oauth.googleClientSecret,
      });
      this.#oauthHandler = new OAuthHandler(config.oauth, idp);
      console.log(`[codeoid] auth provider: ${idp.name}`);
      if (!config.oauth.zeroidClientSecret) {
        // ZeroID v1.12+ refuses an id_token exchange from an unauthenticated
        // client. Warn rather than fail so codeoid still starts against an
        // older ZeroID that does not require it.
        console.warn(
          `[codeoid] CODEOID_ZEROID_CLIENT_SECRET is not set: ZeroID v1.12+ will refuse Google sign-in (register a confidential client "${config.oauth.zeroidClientId}" at ZeroID and set its secret)`,
        );
      }
    } else if (config.oauth) {
      console.warn("[codeoid] local mode: Google OAuth sign-in disabled (it needs ZeroID)");
    }

    // Agent identity registers SPIFFE/WIMSE identities against ZeroID. In local
    // mode there is nothing to register against, and attempting it is exactly
    // the boot-time network dependency local mode exists to avoid. Guarded here
    // (not only in the CLI) so any embedder gets the same guarantee.
    let identityManager: AgentIdentityManager | undefined;
    if (config.agentIdentity && !config.localMode) {
      identityManager = new AgentIdentityManager(
        {
          auth: config.auth,
          accountId: config.agentIdentity.accountId,
          projectId: config.agentIdentity.projectId,
          registrarKey: config.agentIdentity.registrarKey,
          identityExpiresAt: config.agentIdentity.identityExpiresAt,
        },
        this.#store,
      );
    } else if (config.agentIdentity) {
      console.warn(
        "[codeoid] local mode: per-agent ZeroID identity disabled (agents run as anonymous:*)",
      );
    }

    // Build the compression registry once at startup. It's stateless and
    // safe to share across all sessions — rules never mutate.
    const compressionRegistry: CompressionRegistry | undefined = config.fullConfig
      ? createRegistry(config.fullConfig)
      : undefined;

    // Build the hook bus once at startup — config-declared hooks dispatched
    // at every session's seams, uniformly across backends (hooks/bus.ts).
    const hooks = createHookBus(config.fullConfig);
    if (hooks) {
      console.log(`[codeoid] hooks: ${hooks.size} configured`);
    }

    // Unlimited unless the operator configured a bound — see rate-limit.ts for
    // why a hardcoded cap was the wrong default for a single-operator daemon.
    const rateLimiter = new RateLimiter(config.fullConfig?.rateLimit);
    if (config.fullConfig?.rateLimit && !rateLimiter.disabled) {
      const { maxSessionsPerUser, maxCreationsPerHour } = config.fullConfig.rateLimit;
      console.log(
        `[codeoid] session limits: ${maxSessionsPerUser || "unlimited"} concurrent, ` +
          `${maxCreationsPerHour || "unlimited"}/hr per subject`,
      );
    }
    if (config.secretsConfigDir) {
      this.#secretService = new SecretService({ ...(config.fullConfig?.secrets ? { config: config.fullConfig.secrets } : {}), configDir: config.secretsConfigDir, store: this.#store });
    }
    this.#manager = new SessionManager(
      this.#store, this.#transcriptStore, identityManager, rateLimiter,
      // Memory is wired post-construction via initMemory() — see start()
      undefined,
      {
        config: config.fullConfig,
        compressionRegistry,
        hooks,
        // Port-scoped, for the reason local mode port-scopes its token file:
        // it is what distinguishes two daemons on one machine, and it survives
        // restarts so a daemon still recognises its own crashed run.
        daemonId: `${this.#config.host}:${this.#config.port}`,
        ...(config.sandboxRegistry ? { sandboxRegistry: config.sandboxRegistry } : {}),
        ...(this.#secretService ? { secretService: this.#secretService } : {}),
      },
    );

    if (!config.localMode && fed?.role === "hub") {
      this.#federationHub = new FederationHub(this.#store, {
        machineId: fed.machineId ?? "hub",
        machineLabel: fed.machineLabel ?? fed.machineId ?? "hub",
        // fed.machineId is resolved once in config.ts (hub default "hub"), so the
        // dispatcher's and the session manager's local machine id is this one.
        staleGraceMs: fed.staleGraceMs,
        offlineGraceMs: fed.offlineGraceMs,
        recallTimeoutMs: fed.recallTimeoutMs,
        capabilities: fed.capabilities,
      });
      this.#federationHub.setLinkRenewal({
        verify: async (token) => {
          const auth = await this.#verifier.verify(token);
          const refused = linkAuthRefusal(auth);
          if (refused) throw new Error(refused);
          return { sub: auth.sub, accountId: auth.accountId, projectId: auth.projectId, trustLevel: "L1", ...(typeof auth.exp === "number" ? { exp: auth.exp } : {}) };
        },
        // The frame handler reads the socket's own expiry: it follows the renewed token's.
        accepted: (socket, auth) => {
          const data = (socket as unknown as { data?: SocketData }).data;
          if (data?.kind === "federation" && data.auth && typeof auth.exp === "number") data.auth = { ...data.auth, exp: auth.exp };
        },
      });
      this.#manager.setFederationHub(this.#federationHub);
      console.log(`[codeoid] federation: hub enabled (machineId=${this.#federationHub.machineId})`);
    }

    if (!config.localMode && fed?.role === "satellite") {
      // An explicit role with half its settings is a config error, said at start
      // (never a daemon that looks federated and isn't).
      if (!fed.upstream || !fed.machineKey) {
        throw new Error(
          `federation.role is "satellite" but federation.${!fed.upstream ? "upstream" : "machineKey"} is not set: run \`codeoid federation join <hub-url>\` (or \`codeoid federation leave\` to run standalone).`,
        );
      }
      const tokens = new MachineTokenSource({ zeroidUrl: config.auth.baseUrl, machineKey: fed.machineKey });
      const host = new SatelliteHost(this.#manager.federationSatelliteDeps(() => tokens.tenant));
      const machineId = fed.machineId ?? "satellite";
      // Host only: never a credential someone put in the URL.
      const hubName = (() => {
        try {
          return new URL(fed.upstream).host;
        } catch {
          return "the hub";
        }
      })();
      let last = "";
      const satellite = new FederationSatellite(
        {
          machineId,
          machineLabel: fed.machineLabel ?? machineId,
          bootId: randomUUID(),
          upstreamUrl: fed.upstream,
          heartbeatIntervalMs: fed.heartbeatIntervalMs,
          capabilities: { os: process.platform, arch: process.arch, ...fed.capabilities },
          // The first token says whose tenant the link is: what outlived a restart is handed over then.
          getToken: async () => {
            const token = await tokens.getToken();
            host.restore();
            return token;
          },
          allowInsecure: fed.allowInsecureUpstream,
          // Each change of state once: a hub that is down is retried quietly.
          onLink: (state, detail) => {
            const line = `${state}${detail ? `: ${detail}` : ""}`;
            if (line === last) return;
            last = line;
            const log = state === "connected" ? console.log : console.warn;
            log(`[codeoid] federation: link to ${hubName} ${line}`);
          },
        },
        host.callbacks,
      );
      host.attach(satellite);
      this.#manager.setFederationSatelliteHost(host);
      this.#federationSatellite = satellite;
      this.#satelliteHost = host;
      console.log(`[codeoid] federation: satellite of ${hubName} (machineId=${machineId})`);
    }

    const control = config.mcpControl ?? config.fullConfig?.mcpControl;
    if (control?.enabled) {
      const manager = this.#manager;
      const store = this.#store;
      // The OAuth front door (claude.ai connectors): its tokens are verified at /mcp/control only.
      const oauth = control.oauth;
      if (oauth?.enabled && oauth.publicUrl) {
        this.#mcpOAuth = new McpOAuthServer({
          store: new McpOAuthStore(store.database),
          config: {
            publicUrl: oauth.publicUrl,
            redirectUris: oauth.redirectUris,
            accessTokenMinutes: oauth.accessTokenMinutes,
            refreshTokenDays: oauth.refreshTokenDays,
            grantDays: oauth.grantDays,
          },
          audit: (sub, action, detail) => store.audit(sub, action, undefined, detail),
        });
        this.#mcpOAuthIpHeader = oauth.clientIpHeader;
        manager.setMcpOAuth(this.#mcpOAuth);
        console.log(`[codeoid] mcp control: OAuth sign-in for connectors at ${oauth.publicUrl}${CONTROL_MCP_PATH}`);
      } else if (oauth?.enabled) {
        console.warn("[codeoid] mcp control: mcpControl.oauth.enabled needs mcpControl.oauth.publicUrl; OAuth sign-in is off");
      }
      this.#controlMcp = new ControlMcpHttp({
        verifier: this.#mcpOAuth ? new ControlTokenVerifier(this.#verifier, this.#mcpOAuth) : this.#verifier,
        ...(this.#mcpOAuth ? { resourceMetadataUrl: this.#mcpOAuth.resourceMetadataUrl } : {}),
        config: control,
        host: {
          handle: (msg, auth, client) => manager.handle(msg, auth, client),
          disconnectClient: (id) => manager.disconnectClient(id),
          audit: (sub, action, sessionId, detail) => store.audit(sub, action, sessionId, detail),
        },
      });
      console.log(
        `[codeoid] mcp control: ${CONTROL_MCP_PATH} enabled (${control.allowActions ? "observe + act" : "observe only"}${control.requireDelegated ? ", agent tokens only" : ""})`,
      );
    }

    // Default first and labelled: with session.defaultProvider set, which
    // backend unqualified sessions land on is worth seeing at boot.
    const [defaultProvider, ...otherProviders] = this.#manager.providerIds();
    console.log(`[codeoid] providers: ${[`${defaultProvider} (default)`, ...otherProviders].join(", ")}`);
    for (const { id, hint } of this.#manager.unavailableProviders()) {
      console.warn(`[codeoid] provider ${id} unavailable: ${hint}`);
    }

    // Register cleanup functions. ShutdownManager runs them LIFO, so the
    // LAST registered runs FIRST. Order matters: sessions must DRAIN (their
    // final audit/usage writes land in store + memory) BEFORE store/memory
    // close — hence store/memory are registered first (they close last) and
    // sessions is registered after them (drains first).
    // LIFO: registered first, so it runs last — the data is let go once
    // nothing of this daemon's writes to it any more.
    const dataLock = config.dataLock;
    if (dataLock) this.#shutdown.register("data-lock", () => dataLock.release());
    // A lock removed or taken over under this daemon: it stops, rather than share the data with another.
    dataLock?.onLost?.(() => {
      // A shutdown already under way drains and exits on its own: cutting it short loses what it was flushing.
      if (this.#shutdown.isShuttingDown) return;
      this.#shutdown.shutdown("data-lock-lost").then(
        () => process.exit(1),
        () => process.exit(1),
      );
    });
    this.#shutdown.register("memory", async () => {
      if (this.#memory) await this.#memory.close();
    });
    this.#shutdown.register("mcp", async () => {
      await this.#mcpProxy?.closeAll();
      this.#mcpHub?.closeAll();
    });
    this.#shutdown.register("store", () => this.#store.close());
    // The shared opencode server outlives any one session; it stops once
    // they have drained (LIFO: registered before "sessions", runs after it).
    this.#shutdown.register("opencode", () => stopOpencodeServers());
    this.#shutdown.register("sessions", () => this.#manager.drain(10_000));
    // LIFO: registered after sessions → stops BEFORE the drain, so the
    // dispatcher can't claim new work or inject events into draining sessions.
    this.#shutdown.register("dispatcher", () => this.#manager.stopDispatcher());
    // Before the store closes (LIFO): the liveness sweep and satellite frames write to it.
    this.#shutdown.register("federation", () => {
      this.#federationHub?.stop();
      this.#satelliteHost?.stop();
      this.#federationSatellite?.stop();
    });
    // Registered after the dispatcher, so (LIFO) it stops scheduling before
    // the session drain interrupts any run in flight.
    this.#shutdown.register("routines", () => this.#manager.stopRoutines());
    this.#shutdown.register("loops", () => this.#manager.stopLoops());
    this.#shutdown.register("websockets", () => {
      for (const { ws } of this.#sockets.values()) {
        ws.close(1001, "Server shutting down");
      }
    });
    this.#shutdown.register("server", () => {
      this.#bunServer?.stop();
    });
    // LIFO: registered last → runs FIRST, so the published token stops being
    // discoverable before anything else winds down. The token dies with the
    // process (a fresh one is minted next boot), which is what keeps it from
    // becoming a durable credential lying around in the config dir.
    const tokenFile = config.localMode?.tokenFile;
    if (tokenFile) {
      this.#shutdown.register("local-token", () => removeLocalTokenFile(tokenFile));
    }
  }

  get manager(): SessionManager {
    return this.#manager;
  }

  /**
   * The port actually being listened on — differs from `config.port` when the
   * caller passed 0 to let the OS pick. Falls back to the configured value
   * before `start()`.
   */
  get port(): number {
    return this.#bunServer?.port ?? this.#config.port;
  }

  /** Which issuer this daemon verifies tokens against. */
  get authMode(): TokenVerifier["mode"] {
    return this.#verifier.mode;
  }

  // ── Frontend plugin management ──────────────────────────────────────

  use(frontend: Frontend): void {
    this.#frontends.push(frontend);

    // Register frontend cleanup
    this.#shutdown.register(`frontend:${frontend.name}`, () => frontend.stop());
  }

  route(handler: (req: IncomingMessage, res: ServerResponse) => boolean): void {
    this.#httpHandlers.push(handler);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────

  async start(): Promise<void> {
    // Install signal handlers
    this.#shutdown.install();
    // The daemon's handlers release the lock now (the `data-lock` step): the lock's interim ones step aside.
    this.#config.dataLock?.signalsHandled?.();

    // The approval gate judges shell commands as it decides (#431): load the
    // parser before any session runs. A failure leaves every command
    // `unknown` (asked about), never waved through.
    await loadShellParser().catch((err) => console.error(`[codeoid] the shell parser failed to load; every shell command will ask: ${err instanceof Error ? err.message : String(err)}`));

    // Boot memory engine if configured — before resume so ingestion queue is ready.
    if (this.#config.memory) {
      try {
        this.#memory = await createMemory({
          dbPath: this.#config.memory.dbPath,
          embedder: {
            model: this.#config.memory.model,
            cacheDir: this.#config.memory.modelCacheDir,
          },
          embeddingsEnabled: this.#config.memory.embeddings?.enabled,
          maxEmbedWindows: this.#config.memory.embeddings?.maxWindows,
        });
        await this.#memory.init();
        this.#manager.setMemory(this.#memory);
        // Shared in-daemon MCP endpoint over the same live engine, mounted by
        // URL-based backends (gemini-cli via ACP). Loopback URL: the agent
        // subprocess runs on this host regardless of the daemon's bind address.
        this.#memoryMcp = new MemoryMcpHttp(this.#memory);
        this.#manager.setMemoryMcp({
          endpoint: this.#memoryMcp,
          url: `http://127.0.0.1:${this.#config.port}${MEMORY_MCP_PATH}`,
        });
        console.log(
          `[codeoid] memory enabled — episodes -> ${this.#config.memory.dbPath}`,
        );
        // Raw outputs spilled by compressed commands whose tool call never
        // became an episode (the session died first). A day is far longer
        // than any tool call.
        pruneSpill(defaultSpillDir(), 24 * 60 * 60 * 1000);
        // One-time: re-key episodes written under the old path-only workspace
        // ids to the tenant-scoped ids, so memory from before the upgrade stays
        // recallable. Gate on needsWorkspaceMigration() so the session-table
        // read only happens on the first boot, not every restart. Best-effort.
        if (this.#memory.store.needsWorkspaceMigration()) {
          try {
            const r = this.#memory.store.migrateWorkspaceIdsToTenant(
              this.#store.listAllSessionsForMigration(),
              workspaceIdFromPath,
            );
            if (r.migrated) {
              console.log(
                `[codeoid] memory: re-keyed ${r.reKeyed} pre-upgrade episode(s) to tenant-scoped workspaces`,
              );
            }
          } catch (err) {
            console.error(
              `[codeoid] memory workspace migration failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        // One-time: record the owning tenant of every persisted session's
        // workspace, so cross-workspace search (scoped by tenant, #415) still
        // reaches memory written before ownership was tracked. Runs after the
        // re-key above so it registers the ids episodes now carry.
        if (this.#memory.store.needsWorkspaceTenantBackfill()) {
          try {
            const started = Date.now();
            const r = this.#memory.store.backfillWorkspaceTenants({
              sessions: this.#store.listAllSessionsForMigration(),
              workspaceIdFor: workspaceIdFromPath,
              extraTenants: [{ accountId: LOCAL_ACCOUNT_ID, projectId: LOCAL_PROJECT_ID }],
              probeRoots: [homedir()],
            });
            if (r.applied) {
              const unowned =
                r.unowned > 0
                  ? `; ${r.unowned} workspace(s) from destroyed sessions have no provable owner and stay out of cross-workspace search`
                  : "";
              console.log(
                `[codeoid] memory: recorded the owner of ${r.registered} workspace(s) in ${Date.now() - started}ms${unowned}`,
              );
            }
          } catch (err) {
            console.error(
              `[codeoid] memory workspace-owner backfill failed (non-fatal; retried next boot): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      } catch (err) {
        console.error(
          `[codeoid] memory init failed, continuing without recall: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.#memory = null;
      }
    }

    // Cross-backend MCP registry + daemon-owned client pool (see
    // docs/provider-mcp-registry-design.md). Built whether or not memory is on:
    // the registry injects `codeoid_memory` only when memory is enabled, and the
    // hub serves external servers with or without an engine. Providers mount the
    // registry's servers on every backend through one uniform gate.
    // Import global ~/.claude.json servers so a user's existing Claude MCP
    // servers work on every backend; an explicit config entry wins on collision.
    const imported = importClaudeMcpServers();
    const mcpServers = { ...imported, ...(this.#config.fullConfig?.mcpServers ?? {}) };
    const importedCount = Object.keys(imported).length;
    if (importedCount > 0) console.log(`[codeoid] mcp: imported ${importedCount} server(s) from ~/.claude.json`);
    const explicit = new Set(Object.keys(this.#config.fullConfig?.mcpServers ?? {}));
    this.#mcpRegistry = new McpRegistry(mcpServers, {
      memoryEnabled: this.#memory != null,
      imported: new Set(Object.keys(imported).filter((n) => !explicit.has(n))),
    });
    // OAuth for remote servers is codeoid's own — no Highflame dependency. The
    // redirect is the daemon's loopback unless an externally reachable base is
    // configured (a tunnelled or remote daemon).
    const mcpOAuth = new McpOAuth({
      store: this.#store,
      redirectBaseUrl: () =>
        this.#config.fullConfig?.mcpOAuth?.redirectBaseUrl ?? `http://127.0.0.1:${this.port}`,
      env: process.env,
    });
    this.#mcpHub = new McpHub({
      engine: this.#memory,
      toolTimeoutMs: this.#config.fullConfig?.session.mcpToolTimeoutMs,
      daemonEnv: process.env,
      credentials: mcpOAuth,
      // Named credentials' values (workstreams G2): the hub and the relay
      // read them per request, so no backend ever holds one.
      secrets: createSecretStore(this.#config.fullConfig?.credentialStore),
    });
    // The relay for backends that own their MCP clients (#396). Its URL is the
    // loopback, whatever the daemon binds: the agent subprocess is local.
    this.#mcpProxy = new McpProxy({
      registry: this.#mcpRegistry,
      credentials: mcpOAuth,
      hub: this.#mcpHub,
      baseUrl: () => `http://127.0.0.1:${this.#config.port}`,
      env: process.env,
      requestTimeoutMs: this.#config.fullConfig?.session.mcpToolTimeoutMs,
    });
    this.#mcpHub.proxy = this.#mcpProxy;
    const secretService = this.#secretService;
    if (secretService?.enabled && secretService.config.beforeModel) this.#mcpHub.setResultScrub((text) => secretService.scrub(text).text);
    if (secretService) {
      // The relay's per-session tokens are credentials too: matched while they live.
      const live = new Set<string>();
      this.#mcpProxy.tokenListener = {
        minted: (t) => {
          live.add(t);
          secretService.known.invalidate();
        },
        revoked: (t) => {
          live.delete(t);
          secretService.known.invalidate();
        },
      };
      secretService.addKnown("mcp-proxy", () => [...live].map((value) => ({ label: "daemon:mcp-relay-token", value })));
    }
    for (const w of this.#mcpRegistry.warnings) console.warn(`[codeoid] ${w}`);
    // Goal blackboard: loopback URL regardless of bind address — the agent
    // subprocess runs on this host, and the endpoint must not become
    // reachable off-box just because the daemon binds wide.
    this.#manager.setBlackboardUrl(
      `http://127.0.0.1:${this.#config.port}${BLACKBOARD_MCP_PATH}`,
    );
    // The sandbox's `request_directory` (sandbox/request-directory.ts): loopback too.
    this.#manager.setSandboxMcpUrl(`http://127.0.0.1:${this.#config.port}${SANDBOX_MCP_PATH}`);
    this.#manager.setMcp(this.#mcpRegistry, this.#mcpHub, mcpOAuth);
    const mcpCount = this.#mcpRegistry.list().filter((s) => !s.builtin).length;
    if (mcpCount > 0) console.log(`[codeoid] mcp: ${mcpCount} external server(s) registered`);

    // Bind before anything that takes over a previous boot's state (resume,
    // the dispatcher's reclaim, routine and pipeline recovery): those assume
    // that boot is gone, and a start whose port another daemon holds would
    // otherwise run them against that live daemon's database before failing
    // here. Until recovery is done every request is answered 503.
    const self = this;
    const authConfig = this.#config.auth;

    this.#bunServer = Bun.serve({
      port: this.#config.port,
      hostname: this.#config.host,
      // Bun's own default, made explicit so `/mcp/control` can restore exactly
      // this after lifting it for a long wait (see ControlMcpHttp.handle).
      idleTimeout: IDLE_TIMEOUT_SECONDS,

      async fetch(req, server) {
        if (!self.#ready) {
          return new Response("codeoid is starting", { status: 503, headers: { "Retry-After": "1" } });
        }
        const url = new URL(req.url);

        // WebSocket upgrade
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          if (url.pathname === "/federation") {
            const hub = self.#federationHub;
            if (!hub) return new Response("Federation hub not enabled", { status: 404 });
            const authHeader = req.headers.get("authorization") ?? "";
            const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
            if (!token) return new Response("Missing Bearer token", { status: 401 });
            try {
              const auth = await self.#verifier.verify(token);
              const refused = linkAuthRefusal(auth);
              if (refused) return new Response(refused, { status: 403 });
              const success = server.upgrade(req, {
                data: {
                  clientId: randomUUID(),
                  authenticated: true,
                  auth,
                  kind: "federation",
                } satisfies SocketData,
              });
              return success
                ? undefined
                : new Response("WebSocket upgrade failed", { status: 500 });
            } catch {
              return new Response("Invalid token", { status: 401 });
            }
          }
          const success = server.upgrade(req, {
            data: { clientId: randomUUID(), authenticated: false, auth: null, kind: "client" } satisfies SocketData,
          });
          return success
            ? undefined
            : new Response("WebSocket upgrade failed", { status: 500 });
        }

        // HTTP routes
        if (url.pathname === "/health") {
          return Response.json({ status: "ok", version: "0.1.0" });
        }

        // Shared memory MCP endpoint (URL-mounting backends: gemini-cli/codex).
        // Auth is the per-session bearer token minted by the mounting provider;
        // the endpoint fails closed on a missing/unknown token.
        if (url.pathname === MEMORY_MCP_PATH) {
          const ep = self.#memoryMcp;
          if (!ep) return new Response("memory disabled", { status: 503 });
          return ep.handle(req);
        }

        // Goal-blackboard MCP endpoint. Same contract as memory: the bearer
        // token minted per role-child IS the scope (one goal, one role's
        // read/write set), and an unknown token fails closed. Always mounted —
        // unlike memory it has no enable flag, and with no minted tokens every
        // request 401s anyway.
        if (url.pathname === BLACKBOARD_MCP_PATH) {
          return self.#manager.blackboardMcp.handle(req);
        }

        // The sandbox's `request_directory` (sandbox/request-directory.ts): a session's token is its scope, and only
        // the agents on this host (loopback peers, whatever the daemon binds) reach it.
        if (url.pathname === SANDBOX_MCP_PATH) {
          if (!isLoopbackAddress(server.requestIP(req)?.address)) return new Response("Forbidden", { status: 403 });
          return self.#manager.sandboxMcp.handle(req);
        }

        // OAuth MCP relay (#396): Codex, the Gemini CLI and Qwen mount OAuth
        // servers here with a per-session proxy token. Loopback peers only,
        // whatever the daemon binds: the agents run on this host.
        if (url.pathname.startsWith(MCP_PROXY_PATH_PREFIX)) {
          const proxy = self.#mcpProxy;
          if (!proxy) return new Response("not found", { status: 404 });
          return proxy.handle(req, isLoopbackAddress(server.requestIP(req)?.address), {
            // A relayed call may stay quiet as long as its tool runs (or a
            // person answers the server): not the daemon's 10 s idle cut.
            liftIdleTimeout: () => server.timeout(req, 0),
          });
        }

        // Outward control plane (#251). Authorizes with the SAME verifier as
        // the WebSocket handshake and runs every tool through
        // SessionManager.handle, so scopes, tenancy, and audit are the ones
        // every other client gets. Off by default: not mounted = 404, so a
        // probe cannot even tell it exists.
        // A routine's API trigger (docs/routines.md): its own bearer token,
        // one routine per token. 404 like any unknown path when routines are off.
        const routineId = matchFirePath(url.pathname);
        if (routineId && self.#manager.routines) {
          return handleRoutineFire(req, routineId, self.#manager.routines, {
            clientIp: server.requestIP(req)?.address,
          });
        }

        // The OAuth front door's metadata, registration, sign-in and token endpoints.
        if (self.#mcpOAuth) {
          const peer = server.requestIP(req)?.address ?? "unknown";
          const ipHeader = self.#mcpOAuthIpHeader;
          // A proxy's header is believed only when the proxy is on this host.
          // A list's LAST entry is the one the proxy wrote: anything before it came from the caller.
          const forwarded = ipHeader && isLoopbackAddress(peer) ? req.headers.get(ipHeader)?.split(",").at(-1)?.trim() : undefined;
          const answered = await self.#mcpOAuth.handle(req, url, forwarded ? `fwd:${forwarded.slice(0, 64)}` : peer);
          if (answered) return answered;
        }
        if (url.pathname === CONTROL_MCP_PATH && self.#controlMcp) {
          return self.#controlMcp.handle(req, {
            liftIdleTimeout: () => {
              server.timeout(req, 0);
              return () => server.timeout(req, IDLE_TIMEOUT_SECONDS);
            },
          });
        }

        // The provider's redirect after an MCP server sign-in. Unauthenticated
        // by necessity — the browser arrives from the provider — so it
        // completes only for the browser that started the sign-in: the
        // single-use `state` names it, and that browser's binding cookie
        // proves it (McpOAuth.complete). Anything else completes nothing.
        if (url.pathname === MCP_OAUTH_CALLBACK_PATH && req.method === "GET") {
          return self.#mcpOAuthCallback(req, url);
        }

        if (url.pathname === "/config") {
          return Response.json({
            zeroid_url: authConfig.baseUrl,
            // Which issuer this daemon actually verifies against. Same value as
            // `auth.ok`'s authMode; exposed here too so an operator can check
            // the posture with curl before connecting anything.
            auth_mode: self.#verifier.mode,
          });
        }

        // Token exchange proxy (avoids CORS). `/oauth2/token` is the path the
        // web UI posts to same-origin — Vite proxies it in dev; the daemon
        // proxies it when it serves the UI itself (the Telegram Mini App
        // through a tunnel). `/auth/token` is the legacy alias.
        if (
          (url.pathname === "/auth/token" || url.pathname === "/oauth2/token") &&
          req.method === "POST"
        ) {
          // Local mode has no issuer to exchange against, and forwarding would
          // turn the daemon into an unauthenticated egress path to ZeroID for
          // any local process. Refuse it outright rather than proxying a token
          // that could never authenticate here anyway.
          if (self.#config.localMode) {
            return Response.json(
              { error: "token exchange unavailable in local mode" },
              { status: 503 },
            );
          }
          const ip = server.requestIP(req)?.address ?? "unknown";
          if (!proxyRateOk(ip)) {
            return Response.json({ error: "rate limited" }, { status: 429 });
          }
          // Only the content types the exchange legitimately uses.
          const contentType =
            req.headers.get("Content-Type") ?? "application/json";
          const ctBase = contentType.split(";")[0]!.trim().toLowerCase();
          if (
            ctBase !== "application/json" &&
            ctBase !== "application/x-www-form-urlencoded"
          ) {
            return Response.json({ error: "unsupported content-type" }, { status: 415 });
          }
          const clen = Number(req.headers.get("Content-Length") ?? "0");
          if (Number.isFinite(clen) && clen > PROXY_BODY_MAX_BYTES) {
            return Response.json({ error: "request too large" }, { status: 413 });
          }
          try {
            const body = await req.text();
            if (body.length > PROXY_BODY_MAX_BYTES) {
              return Response.json({ error: "request too large" }, { status: 413 });
            }
            // Forward the caller's actual Content-Type — the web UI posts
            // application/x-www-form-urlencoded; hardcoding JSON made ZeroID
            // JSON-parse a form body ("invalid character 'g'"). Forward the
            // source IP so ZeroID's own abuse controls see the real client.
            const fwdHeaders: Record<string, string> = { "Content-Type": contentType };
            if (ip !== "unknown") fwdHeaders["X-Forwarded-For"] = ip;

            // Retry transient upstream 5xx (ZeroID has intermittently returned
            // "500 Internal Server Error" on token exchange). A 4xx is a real
            // rejection (bad/expired key) — never retried. Up to 3 attempts
            // with short backoff so a flaky upstream doesn't fail a login on
            // the first try. Every attempt's status is logged so a recurring
            // 500 is visible in the daemon log (secrets are never logged).
            const ZEROID_URL = `${authConfig.baseUrl}/oauth2/token`;
            let zeroidResp: Response | null = null;
            let data = "";
            for (let attempt = 1; attempt <= 3; attempt++) {
              zeroidResp = await fetch(ZEROID_URL, {
                method: "POST",
                headers: fwdHeaders,
                body,
              });
              data = await zeroidResp.text();
              if (zeroidResp.status < 500) break;
              console.warn(
                `[codeoid] /oauth2/token upstream ${zeroidResp.status} (attempt ${attempt}/3) from ${ZEROID_URL} — body: ${data.slice(0, 200)}`,
              );
              if (attempt < 3) await Bun.sleep(250 * attempt);
            }
            if (zeroidResp && zeroidResp.status >= 400) {
              console.warn(
                `[codeoid] /oauth2/token returning ${zeroidResp.status} to client (ct=${ctBase})`,
              );
            }
            return new Response(data, {
              status: zeroidResp?.status ?? 502,
              headers: { "Content-Type": "application/json" },
            });
          } catch (err) {
            console.error(
              `[codeoid] /oauth2/token proxy error: ${err instanceof Error ? err.message : String(err)}`,
            );
            return Response.json({ error: "ZeroID unreachable" }, { status: 502 });
          }
        }

        // OAuth authorization routes (/auth/authorize, /auth/callback, /auth/provider)
        if (url.pathname.startsWith("/auth/")) {
          if (url.pathname === "/auth/provider" && req.method === "GET" && !self.#oauthHandler) {
            return Response.json({ provider: null });
          }
          if (self.#oauthHandler) {
            const oauthResp = await self.#oauthHandler.handleFetch(req);
            if (oauthResp) return oauthResp;
          }
        }

        // Frontend routes (Web UI etc.)
        for (const frontend of self.#frontends) {
          if ("handleFetch" in frontend && typeof frontend.handleFetch === "function") {
            const resp = await (frontend as { handleFetch: (req: Request) => Promise<Response | null> }).handleFetch(req);
            if (resp) return resp;
          }
        }

        return new Response("Not Found", { status: 404 });
      },

      websocket: {
        // Bound inbound frame size so a client can't send a huge payload
        // (16MB is generous for prompts/attachments + inline import bundles,
        // far under Bun's ~128MB default). Bound the per-client OUTBOUND
        // buffer and auto-close a client that can't keep up — a suspended
        // mobile webview otherwise accrues unbounded server-side buffer during
        // a chatty streaming turn and is never pruned (Bun's send() returns a
        // backpressure code rather than throwing, so the broadcast catch never
        // fires). closeOnBackpressureLimit handles that natively.
        maxPayloadLength: 16 * 1024 * 1024,
        backpressureLimit: 16 * 1024 * 1024,
        closeOnBackpressureLimit: true,
        open(ws) {
          // Auth timeout — client must authenticate within 10 seconds
          const data = ws.data as SocketData;
          if (data.kind === "federation") return;
          data.authTimer = setTimeout(() => {
            if (!data.authenticated) {
              ws.close(4001, "Authentication timeout");
            }
          }, 10_000);
        },

        async message(ws, rawMessage) {
          const data = ws.data as SocketData;
          if (data.kind === "federation") {
            const auth = data.auth;
            // Upgraded only with a verified token; its expiry is enforced on every
            // frame, as for clients (a satellite reconnects with a fresh token).
            if (!auth || (typeof auth.exp === "number" && auth.exp > 0 && auth.exp <= Math.floor(Date.now() / 1000))) {
              ws.close(4003, "Token expired");
              return;
            }
            const raw = typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage);
            self.#federationHub?.handleMessage(ws, raw, {
              sub: auth.sub,
              accountId: auth.accountId,
              projectId: auth.projectId,
              trustLevel: "L1",
              ...(typeof auth.exp === "number" ? { exp: auth.exp } : {}),
            });
            return;
          }
          let parsed: Record<string, unknown>;

          try {
            parsed = JSON.parse(typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage));
          } catch {
            ws.send(JSON.stringify({ type: "response.error", requestId: "", error: "Invalid JSON", code: "invalid_request" }));
            return;
          }

          // First message must be a valid auth frame (schema-validated —
          // unknown fields stripped, malformed frames close the socket).
          if (!data.authenticated) {
            if (data.authTimer) clearTimeout(data.authTimer);
            const authParse = parseAuthMsg(parsed);
            if (!authParse.ok) {
              ws.close(4001, `Invalid auth message: ${authParse.error}`.slice(0, 123));
              return;
            }
            const authMsg = authParse.value;

            try {
              data.auth = await self.#verifier.verify(authMsg.token);
            } catch (err) {
              ws.close(4003, `Authentication failed: ${err instanceof Error ? err.message : "unknown"}`);
              return;
            }
            // The socket closed while the token was verifying: its close
            // handler has already run, so registering it now would leave a
            // dead entry in #sockets for good.
            if (data.closed) return;

            data.authenticated = true;
            data.rawToken = authMsg.token;
            // Record what the client declared so capability-gated behaviour
            // (parts-only streaming, seq resume, …) can branch per connection.
            data.protocolVersion = authMsg.protocolVersion;
            data.capabilities = authMsg.capabilities;
            if (authMsg.client || authMsg.protocolVersion !== undefined) {
              console.log(
                `[codeoid] client authenticated: ${authMsg.client ?? "unknown"} proto=${authMsg.protocolVersion ?? "?"} caps=[${(authMsg.capabilities ?? []).join(",")}]`,
              );
            }
            self.#sockets.set(data.clientId, { ws: ws as unknown as WebSocket, clientId: data.clientId, auth: data.auth });

            ws.send(JSON.stringify({
              type: "auth.ok",
              identity: {
                sub: data.auth.sub,
                name: data.auth.name,
                type: data.auth.delegationDepth === 0 ? "human" : "agent",
              },
              scopes: data.auth.scopes,
              protocolVersion: PROTOCOL_VERSION,
              capabilities: self.#advertisedCapabilities,
              // Registered backends, default first — feeds the new-session
              // provider picker (see AuthOkMsg.providers).
              providers: self.#manager.providerIds(),
              providerInfo: self.#manager.providerInfo(),
              // Which issuer authenticated this connection. Clients render
              // "local" as a visible badge — degradation must never be silent.
              authMode: self.#verifier.mode,
            }));
            return;
          }

          // Enforce token expiry on every message. Without this a
          // continuously-open socket would honor an expired token forever
          // (revocation/expiry only took effect on reconnect). On expiry we
          // close 4003; the client reconnects and re-exchanges its key for a
          // fresh JWT. (Instant revocation of a still-valid token would need
          // a periodic re-verify / revocation check — tracked separately.)
          if (
            typeof data.auth?.exp === "number" &&
            data.auth.exp > 0 &&
            data.auth.exp <= Math.floor(Date.now() / 1000)
          ) {
            self.#sockets.delete(data.clientId);
            self.#manager.disconnectClient(data.clientId);
            ws.close(4003, "Token expired");
            return;
          }

          // Authenticated — validate against the protocol schemas before
          // acting. Unknown fields are stripped (forward-compat: a newer
          // client may send additive fields); unknown message types and
          // out-of-bounds payloads (e.g. text > LIMITS.SEND_TEXT_MAX) are
          // rejected with invalid_request instead of reaching daemon logic.
          const inbound = parseClientMessage(parsed);
          if (!inbound.ok) {
            ws.send(JSON.stringify({
              type: "response.error",
              requestId: typeof parsed.id === "string" ? parsed.id : "",
              error: inbound.error,
              code: "invalid_request",
            }));
            return;
          }
          const msg = inbound.value;
          const client: AttachedClient = {
            id: data.clientId,
            auth: data.auth!,
            // Declared on the auth frame; Session gates capability-specific
            // frames (session.ui_request) on this.
            capabilities: data.capabilities,
            send: (m: DaemonMessage) => {
              try {
                ws.send(JSON.stringify(m));
              } catch { /* client may have disconnected */ }
            },
            // Resolves once the outbound buffer has drained below one replay
            // chunk, so a chunked scrollback replay (#84) paces itself and never
            // accumulates past backpressureLimit. Resolved by `drain` (or, if the
            // socket dies mid-replay, by `close`).
            flush: () => {
              const LOW_WATER = 4 * 1024 * 1024;
              const buffered = (ws as unknown as { getBufferedAmount(): number }).getBufferedAmount();
              if (buffered <= LOW_WATER) return Promise.resolve();
              return new Promise<void>((resolve) => {
                if (!data.drainWaiters) data.drainWaiters = [];
                data.drainWaiters.push(resolve);
              });
            },
          };

          try {
            const response = await self.#manager.handle(msg, data.auth!, client, {
              rawToken: data.rawToken,
            });
            ws.send(JSON.stringify(response));
          } catch (err) {
            ws.send(JSON.stringify({
              type: "response.error",
              requestId: (msg as { id?: string }).id ?? "",
              error: err instanceof Error ? err.message : "Internal error",
              code: "internal",
            }));
          }
        },

        // Backpressure relieved — release any replay chunk waiting to be sent
        // (see the client `flush` above and Session#streamReplay, #84).
        drain(ws) {
          const data = ws.data as SocketData;
          const waiters = data.drainWaiters;
          if (waiters && waiters.length > 0) {
            data.drainWaiters = [];
            for (const resolve of waiters) resolve();
          }
        },

        close(ws) {
          const data = ws.data as SocketData;
          if (data.kind === "federation") {
            self.#federationHub?.handleDisconnect(ws);
            return;
          }
          if (data.authTimer) clearTimeout(data.authTimer);
          // Unblock any in-flight replay flush so its stream loop can observe
          // the detach and stop instead of awaiting a drain that never comes.
          if (data.drainWaiters && data.drainWaiters.length > 0) {
            const waiters = data.drainWaiters;
            data.drainWaiters = [];
            for (const resolve of waiters) resolve();
          }
          data.closed = true;
          self.#manager.disconnectClient(data.clientId);
          self.#sockets.delete(data.clientId);
        },
      },
    });

    console.log(`[codeoid] daemon listening on ${this.#config.host}:${this.#config.port}`);

    // Publish the local-mode token for clients on this machine once the port
    // is ours (a start that couldn't bind must not replace a running daemon's
    // token), in the same tick as the bind: no request is answered before
    // the token is readable.
    const localMode = this.#config.localMode;
    if (localMode?.tokenFile) {
      writeLocalTokenFile(localMode.tokenFile, localMode.token);
      console.log(`[codeoid] local-mode token published to ${localMode.tokenFile} (0600)`);
    }

    // Resume sessions from transcripts
    const resumed = await this.#manager.resumeSessions();
    if (resumed > 0) {
      console.log(`[codeoid] resumed ${resumed} session(s) from transcript`);
    }

    // Start the dispatch queue AFTER resume: the first tick reclaims tasks
    // claimed by the previous boot, and surviving workers must already be
    // back in the session map for continuation to find them.
    this.#manager.startDispatcher();
    this.#manager.startLoops();

    // Re-drive any SDLC pipelines interrupted mid-run before the restart
    // (no-op when the pipeline feature is disabled).
    this.#manager.startPipelines();
    // After resume: boot recovery closes runs a previous process left in flight.
    this.#manager.startRoutines();
    this.#federationHub?.startLivenessSweep();
    // After the dispatcher: an assignment the hub sends at once has somewhere to run.
    this.#federationSatellite?.start();
    this.#ready = true;

    // Start all registered frontends
    const ctx: FrontendContext = {
      manager: this.#manager,
      store: this.#store,
      auth: this.#config.auth,
      verifier: this.#verifier,
      httpServer: null as unknown as Server, // Not used with Bun.serve
      host: this.#config.host,
      port: this.#config.port,
    };

    for (const frontend of this.#frontends) {
      try {
        await frontend.start(ctx);
        console.log(`[codeoid] frontend started: ${frontend.name}`);
      } catch (err) {
        console.error(`[codeoid] frontend failed to start: ${frontend.name}`, err);
      }
    }
  }

  async stop(): Promise<void> {
    await this.#shutdown.shutdown("manual");
  }

  /**
   * After a {@link start} that failed (its port taken, say): close what start
   * opened before it failed, memory above all, whose embedding worker torn
   * down with native work pending crashes Bun (#453), and nothing else. Not
   * {@link stop}: its steps remove this port's local-mode token, which on a
   * taken port is the running daemon's.
   */
  async abortStart(): Promise<void> {
    const memory = this.#memory;
    this.#memory = null;
    try {
      await memory?.close();
    } catch (err) {
      console.error(`[codeoid] closing memory after a failed start failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Complete an MCP server sign-in from the provider's redirect, and tell
   *  the user in the tab it landed in. */
  async #mcpOAuthCallback(req: Request, url: URL): Promise<Response> {
    const q = url.searchParams;
    const state = q.get("state") ?? "";
    const cookie = mcpOAuthBindingCookieName(state);
    try {
      const done = await this.#manager.completeMcpOAuth(
        {
          state,
          ...(q.get("code") ? { code: q.get("code")! } : {}),
          ...(q.get("error") ? { error: q.get("error")! } : {}),
          ...(q.get("error_description") ? { errorDescription: q.get("error_description")! } : {}),
        },
        { binding: readCookie(req, cookie) },
      );
      // No ZeroID subject on a browser redirect; the tenant the state named stands in.
      this.#store.audit(
        "mcp-oauth-callback",
        "mcp.oauth.complete",
        "",
        `server=${done.server} account=${done.tenant.accountId} project=${done.tenant.projectId}`,
      );
      return oauthResultPage(200, `${done.server} is connected`, "You can close this tab and return to codeoid.", cookie);
    } catch (err) {
      return oauthResultPage(400, "Sign-in did not complete", redact(err instanceof Error ? err.message : String(err)));
    }
  }
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function oauthResultPage(status: number, title: string, detail: string, clearCookie?: string): Response {
  const esc = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const body = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color:#222;background:#fff}@media (prefers-color-scheme:dark){body{color:#eee;background:#111}}</style></head><body><h1>${esc(title)}</h1><p>${esc(detail)}</p></body></html>`;
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // The URL that reached us carries a code; keep it out of caches and referrers.
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      // The binding is spent once the sign-in completes.
      ...(clearCookie ? { "Set-Cookie": `${clearCookie}=; Path=/; Max-Age=0; SameSite=Lax` } : {}),
    },
  });
}
