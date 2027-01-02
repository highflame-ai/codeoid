#!/usr/bin/env bun
/**
 * Codeoid CLI — terminal interface + daemon launcher.
 *
 * Usage:
 *   codeoid start                         Start daemon (+ Telegram + Web UI)
 *   codeoid ls                            List active sessions
 *   codeoid new <name> <workdir>          Create a new session
 *   codeoid attach <name|id>              Attach to a session (streaming)
 *   codeoid send <name|id> <message>      Send a one-shot message
 *   codeoid interrupt <name|id>           Interrupt a running agent
 *   codeoid approve <name|id> [yes|no]    Approve/deny pending permission
 *   codeoid undo <name|id> [files [yes|force]]  Take back the last message
 *   codeoid fork <name|id> [--at N]       Fork (after prompt N, with its files)
 *   codeoid skill allow <command>          Pre-approve a skill's command (unattended runs)
 *   codeoid destroy <name|id>             Destroy a session
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { type Command, program } from "commander";
// Single source of truth for the CLI version — bun inlines this JSON at build,
// so `codeoid --version` always matches the published package (no hand-synced
// string to drift). release-smoke asserts these two stay equal.
import pkg from "../package.json" with { type: "json" };
import { acquireDaemonLocks, type DaemonLocks, DataDirLockError, daemonOwnedDirs } from "./daemon/data-lock.js";
import { sandboxConfigOf } from "./daemon/sandbox/policy.js";
import { createDefaultSandboxRegistry } from "./daemon/sandbox/registry.js";
import { sandboxRoot, sweepPrivateHomes } from "./daemon/sandbox/root.js";
import { DaemonServer } from "./daemon/server.js";
import { DefaultProviderError } from "./daemon/providers/registry.js";
import { clearStaleOpencodeCredentials } from "./daemon/providers/opencode/credentials.js";
import { opencodeSecretLocations } from "./daemon/providers/opencode/resolve.js";
import { parseRoleSpec } from "./daemon/collaboration.js";
import { type ModelBinding, roleBindingsFromSpecs } from "./daemon/pipeline/binding.js";
import {
  assertLocalBindAllowed,
  isLoopbackHost,
  LOCAL_TOKEN_ENV,
  LocalUiLinks,
  mintLocalToken,
  removeLocalTokenFile,
  UI_LINK_START_TTL_MS,
  uiLinkUrl,
} from "./daemon/local-auth.js";
import {
  CAPABILITIES,
  type CollaborationConfig,
  type RoutineScheduleWire,
  type RoutineSpecWire,
  ENDPOINT_TEMPLATES,
  endpointTemplate,
  LOGIN_CAPABLE_BACKENDS,
  type LoginBackend,
  routineFirePath,
} from "./protocol/types.js";
import { ALL_SCOPES_STRING } from "./protocol/scopes.js";
import { TerminalClient } from "./terminal/client.js";
import { bedrockFromSettings, formatAccounts, formatClaudeAccounts, parseHeaderFlags, parseSettingFlags } from "./terminal/claude-accounts.js";
import { formatEndpoints, formatTemplates, importPiModels, parseModelFlags, parseTokens } from "./terminal/endpoints.js";
import type { ClientMessage, DaemonMessage, EffortLevel, EndpointFlavor, EndpointInfo, SessionInfo, SessionSandboxSetting, SettingField, SettingValue, SettingsManifest, SettingsSnapshot } from "./protocol/types.js";
import { sanitizeTerminalOutput } from "./tui/ansi/codes.js";
import { parseEffort } from "@highflame/codeoid-core";
import { mcpConfig, mcpHeaders } from "./terminal/mcp-control-cli.js";
import { cleartextOffHost, controlUrl, MCP_SCOPE_PRESETS, TokenError } from "./terminal/token.js";
import { parseTargets } from "./terminal/compare.js";
import {
  formatRoutine,
  formatRoutineList,
  formatRun,
  type RoutineFlags,
  relativeTime,
  scheduleFromFlags,
  specFromFlags,
} from "./terminal/routine-format.js";
import { appliesNote, findField, formatSettingValue, parseSettingValue, settingsLines } from "./terminal/settings.js";
import { formatLoop, formatLoopRow, formatWatch, formatWatchRow, parseCheckFlag, parseCiFlag, parseTrustHeadFlag, trustHeadOption } from "./terminal/loop-format.js";
import {
  getConfigDir,
  getLocalTokenPath,
  loadConfig,
  loadDotEnv,
  resolveZeroidUrl,
  ZEROID_PRESETS,
} from "./config.js";

program
  .name("codeoid")
  .description("Identity-first remote control plane for AI coding agents")
  .version(pkg.version);

// ── Daemon ────────────────────────────────────────────────────────────────────

program
  .command("start")
  .description("Start the Codeoid daemon with all frontends")
  .option("-p, --port <port>", "Port to listen on", "7400")
  .option("--host <host>", "Host to bind to", "127.0.0.1")
  .option("--no-telegram", "Disable Telegram bot")
  .option("--no-slack", "Disable the Slack frontend")
  .option("--no-web", "Disable Web UI")
  .option(
    "--local",
    "Run without ZeroID: no account, no login, no network. Mints a token for local clients and binds loopback only. Degraded — no verified identity (see docs/local-mode.md)",
  )
  .option(
    "--local-allow-remote",
    "Permit --local on a non-loopback bind. UNSAFE: the minted token becomes the only thing guarding an agent with shell access",
  )
  .action(async (opts) => {
    // Load ~/.codeoid/.env before anything reads process.env — this is where
    // env-only secrets (TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS) live so
    // they survive daemon restarts regardless of which shell launched it.
    const dotenvKeys = loadDotEnv();
    if (dotenvKeys.length > 0) {
      console.log(
        `[codeoid] loaded ${dotenvKeys.length} var(s) from ~/.codeoid/.env: ${dotenvKeys.join(", ")}`,
      );
    }
    const config = loadConfig();

    // ── Auth posture ──────────────────────────────────────────────
    // Exactly one decision, made here: local mode or the ZeroID path. It
    // reaches the daemon as `localMode` and nothing downstream branches again.
    let localMode: { token: string; tokenFile: string } | undefined;
    const bindHost: string = opts.host;
    const bindPort = Number.parseInt(opts.port, 10);
    if (opts.local) {
      try {
        assertLocalBindAllowed(bindHost, Boolean(opts.localAllowRemote));
      } catch (err) {
        console.error(`\n${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      }
      // An operator-supplied token (CODEOID_LOCAL_TOKEN) lets a container or a
      // script pin it; otherwise mint a fresh one for this process.
      localMode = {
        token: process.env[LOCAL_TOKEN_ENV] || mintLocalToken(),
        // Port-scoped: a second local daemon must not clobber this one's token,
        // nor delete it on its own shutdown.
        tokenFile: getLocalTokenPath(bindPort),
      };
    }

    // One daemon per data directory: before anything is opened or cleaned
    // up (the store, boot recovery, opencode's key files), lock each one
    // this daemon owns, or say who holds it and stop (data-lock.ts).
    let dataLock: DaemonLocks;
    try {
      // CODEOID_DATA_LOCK_CHECK_MS: how often the daemon checks its locks are still its own (tests; default a minute).
      const checkMs = Number(process.env.CODEOID_DATA_LOCK_CHECK_MS) || undefined;
      dataLock = acquireDaemonLocks(daemonOwnedDirs(config), { port: bindPort, ...(checkMs ? { checkMs } : {}) });
    } catch (err) {
      if (!(err instanceof DataDirLockError)) throw err;
      console.error(`\n[codeoid] the daemon couldn't start: ${err.message}\n`);
      process.exit(1);
    }

    // The OS sandbox agents' commands run in (#448): on by default. The
    // daemon's private temp root first: every sandbox hides it, so what the
    // daemon makes there later (a sign-in's home) is hidden from each.
    sandboxRoot();
    // Backends' private homes a killed daemon left in the transcripts dir hold
    // copies of their logins: removed now that the dir is this daemon's (root.ts).
    if (config.transcriptDir) {
      // Codex refuses to keep its sandbox helper under a temp dir: its private home must not be under /tmp.
      const t = resolve(config.transcriptDir);
      if (t === "/tmp" || t.startsWith("/tmp/") || t.startsWith(`${resolve(tmpdir())}/`))
        console.warn(`[codeoid] the transcripts dir ${t} is under a temp dir: Codex sessions in the bubblewrap sandbox can't run commands there (codex won't keep its sandbox helper under a temp dir). Point transcriptDir elsewhere.`);
      try {
        const swept = sweepPrivateHomes(config.transcriptDir, { exclusive: true });
        if (swept) console.log(`[codeoid] removed ${swept} private home dir(s) a previous daemon left behind`);
      } catch (err) {
        console.warn(`[codeoid] couldn't sweep old private homes: ${(err as Error).message}`);
      }
    }
    const sandboxConfig = sandboxConfigOf(config);
    const sandboxRegistry = createDefaultSandboxRegistry(sandboxConfig);
    void sandboxRegistry.resolve(sandboxConfig.provider).then((r) => {
      if (r.kind === "off") console.warn("[codeoid] sandbox: off (sandbox.provider) — agents' commands run with your full rights");
      else if (r.kind === "unknown") console.warn(`[codeoid] sandbox: ${r.reason}`);
      else if (r.probe.available) console.log(`[codeoid] sandbox: ${r.provider.displayName}, network ${sandboxConfig.network}`);
      else console.warn(`[codeoid] sandbox: ${r.provider.displayName} can't run here (${r.probe.reason}) — interactive sessions run unsandboxed and say so; autonomous ones, routines and loops won't start`);
    });

    let daemon: DaemonServer;
    try {
      daemon = new DaemonServer({
        dataLock,
        sandboxRegistry,
        // What sessions store is scrubbed of secrets (docs/secrets-and-memory-design.md §2).
        secretsConfigDir: getConfigDir(),
        port: bindPort,
        host: bindHost,
        dbPath: config.dbPath,
        transcriptDir: config.transcriptDir,
        auth: config.auth,
        localMode,
        // ZeroID-dependent subsystems are simply not passed in local mode. (The
        // daemon guards these too — belt and suspenders — so an embedder that
        // builds its own DaemonConfig gets the same offline guarantee.)
        oauth: localMode ? undefined : config.oauth,
        agentIdentity: localMode ? undefined : config.agentIdentity,
        memory: config.memory?.enabled
          ? {
              dbPath: config.memory.dbPath,
              model: config.memory.model,
              modelCacheDir: config.memory.modelCacheDir,
              embeddings: config.memory.embeddings,
            }
          : undefined,
        // Forward the full config so session-level features (compress, etc.)
        // get the parsed shape rather than re-reading env/file.
        fullConfig: config,
      });
    } catch (err) {
      // A misconfigured default backend is operator error: say what to fix
      // and stop. Anything else is a bug and keeps its stack trace.
      if (!(err instanceof DefaultProviderError)) throw err;
      console.error(`\n[codeoid] ${err.message}\n`);
      process.exit(1);
    }
    // ── Register frontends ────────────────────────────────────────

    // Web UI (always enabled unless --no-web) — the SolidJS app at /ui,
    // single-origin so one HTTPS tunnel also serves as a Telegram Mini App.
    // In local mode on a loopback bind, a one-time link signs a browser in:
    // the banner's, then `codeoid ui`'s. The page itself never carries the
    // token (a sandboxed command on the loopback could fetch it, #448 round 4).
    // On a wide bind there is no link: the operator pastes the token.
    let uiLinks: LocalUiLinks | undefined;
    if (opts.web !== false) {
      const { WebUiFrontend } = await import("./frontends/web-ui/index.js");
      if (localMode && isLoopbackHost(bindHost)) uiLinks = new LocalUiLinks();
      // Thread the embed-SSO allowlist so the served index.html publishes it to
      // the web UI's trusted-framing-origin gate. Empty ⇒ hash handoff disabled.
      daemon.use(new WebUiFrontend(config.embed?.allowedOrigins ?? [], localMode && uiLinks ? { token: localMode.token, links: uiLinks } : undefined));
    }

    // Telegram (enabled when TELEGRAM_BOT_TOKEN is set)
    if (opts.telegram !== false) {
      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      const allowedIds = (process.env.TELEGRAM_ALLOWED_USER_IDS ?? "")
        .split(",")
        .map(Number)
        .filter(Boolean);

      if (botToken && localMode) {
        // Telegram is reached through Telegram's servers — a remote surface.
        // Local mode's trust model is "whoever can read a file on this box".
        // Those two do not belong together, so this is a hard skip, not a
        // warning-and-continue. (The frontend itself also refuses.)
        console.warn(
          "[codeoid] local mode: Telegram frontend NOT started (it needs ZeroID identities). " +
            "Run `codeoid login` and start without --local to use it.",
        );
      } else if (botToken && allowedIds.length > 0) {
        const { TelegramFrontend } = await import("./frontends/telegram/index.js");
        daemon.use(new TelegramFrontend(botToken, allowedIds));
      } else if (botToken) {
        console.log("[codeoid] TELEGRAM_BOT_TOKEN set but TELEGRAM_ALLOWED_USER_IDS missing — skipping Telegram");
      }
    }

    // Slack (enabled when CODEOID_SLACK_APP_TOKEN and CODEOID_SLACK_BOT_TOKEN are set; docs/slack.md)
    if (opts.slack !== false) {
      const appToken = process.env.CODEOID_SLACK_APP_TOKEN;
      const botToken = process.env.CODEOID_SLACK_BOT_TOKEN;
      const allowed = (process.env.CODEOID_SLACK_ALLOWED_USER_IDS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if ((appToken || botToken) && localMode) {
        // Reached through Slack's servers: a remote surface, which local mode's trust model doesn't cover.
        console.warn("[codeoid] local mode: Slack frontend NOT started (it needs ZeroID identities). Run `codeoid login` and start without --local to use it.");
      } else if (appToken && botToken && allowed.length > 0) {
        const { SlackFrontend } = await import("./frontends/slack/index.js");
        const teamId = process.env.CODEOID_SLACK_TEAM_ID?.trim();
        daemon.use(new SlackFrontend(appToken, botToken, allowed, teamId ? { teamId } : {}));
      } else if (appToken || botToken) {
        console.log("[codeoid] Slack needs CODEOID_SLACK_APP_TOKEN, CODEOID_SLACK_BOT_TOKEN and CODEOID_SLACK_ALLOWED_USER_IDS — skipping Slack");
      }
    }

    try {
      await daemon.start();
    } catch (err) {
      // Its port taken (another daemon runs there), or anything else: not started.
      console.error(`\n[codeoid] the daemon couldn't start: ${err instanceof Error ? err.message : String(err)}\n`);
      await daemon.abortStart();
      process.exit(1);
    }

    // ZeroID mode: sweep a stale local-mode token for THIS port. Reaching here
    // means we successfully bound it, so no local-mode daemon can be listening
    // on it, so any token file left by one (killed -9, power loss — the graceful
    // path removes its own) is definitively dead. Without this, clients would
    // keep presenting it and get an opaque 4003 against a ZeroID daemon.
    // Deliberately AFTER the bind — doing it before would delete a live
    // daemon's credential when our own bind then failed with EADDRINUSE.
    if (!localMode) {
      removeLocalTokenFile(getLocalTokenPath(bindPort));
    }
    // opencode key files a daemon that's gone left — with opencode since
    // disabled or gone, or its dbPath moved — don't stay on disk. A running
    // daemon's (another port, or the one whose port we'd have taken) are
    // its own: its server reads them again as it loads each new location.
    clearStaleOpencodeCredentials(opencodeSecretLocations(config).dirs);

    const displayHost = bindHost === "0.0.0.0" || bindHost === "::" ? "localhost" : bindHost;
    if (opts.web !== false) {
      console.log(`[codeoid] web UI: http://${displayHost}:${opts.port}/ui/`);
    }

    if (localMode) {
      printLocalModeBanner({
        token: localMode.token,
        tokenFile: localMode.tokenFile,
        host: displayHost,
        port: String(opts.port),
        loopback: isLoopbackHost(bindHost),
        web: opts.web !== false,
        ...(uiLinks ? { link: uiLinkUrl(`http://${displayHost}:${opts.port}`, uiLinks.mint(UI_LINK_START_TTL_MS)) } : {}),
      });
    }
  });

/**
 * The post-start local-mode banner.
 *
 * Prints what the operator needs to do next and what they gave up, in that
 * order. The token is printed on purpose (the Jupyter model): it is a
 * loopback-scoped, process-lifetime credential, and printing it is what makes
 * the mode usable from a second terminal without any setup step.
 */
function printLocalModeBanner(o: {
  token: string;
  tokenFile: string;
  host: string;
  port: string;
  loopback: boolean;
  web: boolean;
  /** The one-time link that signs a browser in (loopback local mode). */
  link?: string;
}): void {
  const lines: string[] = [
    "",
    "  Codeoid is running in LOCAL MODE — no ZeroID, no account, no login.",
    "",
    "  Connect from another terminal (the token is picked up automatically):",
    "      codeoid tui",
    "      codeoid new demo .        # then: codeoid send demo \"summarize this repo\"",
    "",
  ];
  if (o.web) {
    lines.push(
      o.link
        ? `  Or open the web UI — this link signs one browser in (once, within ${Math.round(UI_LINK_START_TTL_MS / 60_000)} minutes):\n      ${o.link}\n    later, a new link:  codeoid ui`
        : `  Or open the web UI and paste the token below:  http://${o.host}:${o.port}/ui/`,
      "",
    );
  }
  lines.push(
    `  Token:  ${o.token}`,
    `          (also at ${o.tokenFile}, removed on shutdown; set CODEOID_LOCAL_TOKEN to pin it)`,
    "",
    "  What is OFF in this mode: per-agent and sub-agent identity, delegation,",
    "  scope attenuation, revocation, cryptographic audit attribution, sharing.",
    "  Audit still records every action, but the principal is self-asserted.",
    "",
    "  What still works: memory + recall, every backend, cross-backend fork,",
    "  conductor + dispatch, compression, worktrees, cost telemetry, TUI + web.",
    "",
    "  Sessions here live in the reserved `local/local` tenant, so they will NOT",
    "  appear after a later `codeoid login`. That is isolation, not data loss.",
    "",
    "  Ready for real identities?  codeoid login    (docs/local-mode.md)",
    "",
  );
  console.log(lines.join("\n"));
}

// ── Auth ──────────────────────────────────────────────────────────────────────

/**
 * The full scope set codeoid asks ZeroID to mint for a session-driving key.
 *
 * DERIVED, never hand-listed. This was previously a literal array that drifted
 * from the canonical set in both directions: it omitted seven real scopes
 * (`settings:read`/`settings:write`, `fleet:read`, and all four `pipeline:*`)
 * and requested four that were never scopes at all (`tools:*`). A login token
 * therefore could not reach the settings screen, the fleet board, or any
 * pipeline verb — which surfaced as a bare "Missing scope: settings:read" on a
 * daemon whose config was otherwise fine, and which no amount of re-login or
 * ZeroID upgrading could fix.
 *
 * `ALL_SCOPES` is the single source of truth (`ALL_SCOPES_STRING` is the same
 * join, already used by the terminal + TUI clients). `login-scope-drift.test.ts`
 * fails if a future scope is added and this silently falls behind again.
 *
 * Note this is an OWNER-tier token: it includes `settings:write` and
 * `pipeline:manage`. That matches the single-operator daemon codeoid is built
 * for — the key is minted by, and for, the person who runs it. Delegated or
 * shared access is expressed by exchanging this token DOWN (the conductor and
 * watcher paths already do exactly that), not by under-minting it here.
 */
const CODEOID_LOGIN_SCOPES = ALL_SCOPES_STRING;

/** Read a secret from the TTY without echoing it (handles paste + backspace). */
function readSecret(promptText: string): Promise<string> {
  process.stdout.write(promptText);
  const stdin = process.stdin;
  // Non-TTY (piped) input: read a single line plainly.
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let buf = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (c: string) => {
        buf += c;
      });
      stdin.on("end", () => resolve(buf.trim()));
    });
  }
  return new Promise((resolve) => {
    stdin.setRawMode(true);
    stdin.resume();
    let buf = "";
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(buf.trim());
          return;
        }
        if (ch === "\u0003") process.exit(130); // Ctrl-C
        else if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** Merge-write the raw config.json (preserves existing keys, no defaults baked in). */
function writeConfigKeys(updates: Record<string, unknown>): string {
  const dir = getConfigDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.json");
  let current: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      current = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      // Corrupt file — refuse to clobber silently.
      throw new Error(`Existing ${path} is not valid JSON; fix or remove it first.`);
    }
  }
  const merged = { ...current, ...updates };
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  // `mode` applies only to a file this made: one that existed keeps its own.
  chmodSync(path, 0o600);
  return path;
}

program
  .command("ui")
  .description("Open the web UI; on a local-mode daemon, with a one-time link that signs this browser in")
  .option("--no-open", "print the link, don't open a browser")
  .action(async (opts) => {
    const { browserOpener, webUiLink } = await import("./terminal/ui-link.js");
    const link = await webUiLink(loadConfig().daemonUrl);
    if ("error" in link) {
      console.error(`codeoid ui: ${link.error}`);
      process.exit(1);
    }
    console.log(link.url);
    if (link.signsIn) console.log(`  (signs one browser in, once, within ${Math.round((link.expiresInMs ?? 0) / 1000)} seconds)`);
    if (opts.open === false) return;
    // Never with the code in a program's argv where a sandboxed command could read it (browserOpener).
    const opener = browserOpener(link.url);
    if (!opener) return;
    try {
      const proc = Bun.spawn(opener.argv, { stdin: opener.stdin !== undefined ? Buffer.from(opener.stdin) : "ignore", stdout: "ignore", stderr: "ignore" });
      // What reads the link from stdin is waited for (briefly), so it gets all of it; a browser xdg-open runs isn't.
      if (opener.stdin !== undefined) await Promise.race([proc.exited, Bun.sleep(10_000)]);
      proc.unref();
    } catch {
      /* the link is printed */
    }
  });

program
  .command("login [apiKey]")
  .description(
    "Authenticate with a ZeroID key (mint one in Studio's Code Agents screen). Stores it in ~/.codeoid/config.json.",
  )
  .option(
    "--zeroid <preset-or-url>",
    `ZeroID issuer: ${Object.keys(ZEROID_PRESETS).join(" | ")} | <url> (default: highflame SaaS)`,
  )
  .option("--no-verify", "Skip the token-exchange check and just save the key")
  .action(
    async (
      apiKeyArg: string | undefined,
      opts: { zeroid?: string; verify?: boolean },
    ) => {
      // Resolve the issuer: explicit --zeroid wins, else whatever config resolves to.
      const issuerInput = opts.zeroid;
      const baseUrl = issuerInput
        ? resolveZeroidUrl(issuerInput)
        : loadConfig().zeroidUrl;

      const apiKey =
        apiKeyArg ??
        process.env.CODEOID_API_KEY ??
        (await readSecret("Paste your ZeroID key (zid_sk_...): "));
      if (!apiKey) {
        console.error("No key provided.");
        process.exit(1);
      }

      // Verify by exchanging the key for a token (unless --no-verify).
      if (opts.verify !== false) {
        process.stdout.write(`Verifying against ${baseUrl} ... `);
        try {
          const res = await fetch(`${baseUrl}/oauth2/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              grant_type: "api_key",
              api_key: apiKey,
              scope: CODEOID_LOGIN_SCOPES,
            }),
          });
          if (!res.ok) {
            console.error(`failed (HTTP ${res.status}).`);
            console.error(`  ${(await res.text()).slice(0, 300)}`);
            process.exit(1);
          }
          const body = (await res.json()) as { access_token?: string };
          if (!body.access_token) {
            console.error("failed: no access_token in response.");
            process.exit(1);
          }
          const claims = JSON.parse(
            Buffer.from(body.access_token.split(".")[1] ?? "", "base64").toString("utf8"),
          ) as { sub?: string; scope?: string[]; scopes?: string[] };
          console.log("ok.");
          console.log(`  subject: ${claims.sub ?? "(unknown)"}`);
          const scopes = claims.scope ?? claims.scopes ?? [];
          console.log(`  scopes:  ${scopes.length ? scopes.join(", ") : "(none)"}`);
        } catch (err) {
          console.error(`failed: ${err instanceof Error ? err.message : String(err)}`);
          console.error(`  (Is ${baseUrl} reachable? Override with --zeroid.)`);
          process.exit(1);
        }
      }

      // Persist. Store the issuer symbolically (preset name or URL as given) so
      // the file stays readable; only touch zeroidUrl when --zeroid was passed.
      const updates: Record<string, unknown> = { apiKey };
      if (issuerInput) updates.zeroidUrl = issuerInput;
      const path = writeConfigKeys(updates);
      console.log(`Saved to ${path} (mode 600).`);
      console.log(
        "Next: start the daemon with `codeoid start` (or `bun src/cli.ts start` from a source checkout).",
      );
    },
  );

// ── Session commands ──────────────────────────────────────────────────────────

program
  .command("ls")
  .description("List active sessions")
  .action(async () => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.listSessions();
    client.disconnect();
  });

// ── Accounts for every backend (accounts.ts; Claude's — claude-accounts.ts) ──

const account = program
  .command("account")
  .description(
    "Accounts for every backend: several credentials per backend (Claude subscriptions, ChatGPT sign-ins, API keys…), a default per backend, and a per-session choice",
  );

/** Run one account request against the daemon and print the result. */
async function accountRequest(build: (id: string) => ClientMessage, onOk?: (resp: DaemonMessage) => void): Promise<void> {
  const config = loadConfig();
  const client = new TerminalClient(config);
  await client.connect();
  const resp = await client.request(build(randomUUID()));
  client.disconnect();
  if (resp.type === "response.error") {
    console.error(`Error: ${resp.error}`);
    process.exitCode = 1;
    return;
  }
  if (resp.type === "claude.accounts.result") console.log(formatClaudeAccounts(resp.accounts, resp.defaultAccount));
  if (resp.type === "accounts.result") console.log(formatAccounts(resp.backends));
  onOk?.(resp);
}

const backendOption = "--backend <id>";
const backendHelp = "the backend the account is for: claude, codex, gemini-cli, antigravity, openai, gemini, qwen, pi, llamacpp, or oai:<endpoint> (default: claude)";

account
  .command("ls")
  .description("List accounts and defaults — every backend, or one")
  .option(backendOption, "only this backend")
  .action((o: { backend?: string }) => accountRequest((id) => ({ type: "accounts.list", id, ...(o.backend ? { backend: o.backend } : {}) })));

account
  .command("login <name>")
  .description(
    "Sign in as account <name>: a Claude Pro/Max subscription (claude setup-token), a ChatGPT account for codex (device code), or a Google AI Pro/Ultra subscription for antigravity (agy, Linux with bubblewrap). Never touches your own login.",
  )
  .option(backendOption, "claude (default), codex or antigravity")
  .option("--replace", "replace an existing account of that name")
  .action(async (name: string, o: { backend?: string; replace?: boolean }) => {
    const backend = (o.backend ?? "claude") as LoginBackend;
    if (!LOGIN_CAPABLE_BACKENDS.includes(backend)) {
      console.error(`Error: ${backend} has no sign-in — one of: ${LOGIN_CAPABLE_BACKENDS.join(", ")}`);
      process.exit(1);
    }
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    const started = await client.request({ type: "backend.login.start", id: randomUUID(), backend, account: name, ...(o.replace ? { replace: true } : {}) });
    if (started.type !== "backend.login.start.result") {
      client.disconnect();
      console.error(`Error: ${started.type === "response.error" ? started.error : started.type}`);
      process.exit(1);
    }
    const { login } = started;
    let done: DaemonMessage;
    if (login.mode === "device") {
      console.log(`\nOpen this link in a browser and sign in to the account you want as "${name}":\n\n  ${login.verificationUrl}\n\nThen enter this code there:  ${login.userCode}\n`);
      console.log("Waiting for you to approve…");
      // As long as the attempt lives (minutes), not the usual 30s.
      const waitMs = Math.max(60_000, login.expiresAt - Date.now() + 30_000);
      try {
        done = await client.request({ type: "backend.login.wait", id: randomUUID(), loginId: login.loginId }, waitMs);
      } catch (err) {
        client.disconnect();
        console.error(`Error: ${(err as Error).message} — if you approved, the account appears in \`codeoid account ls --backend ${backend}\``);
        process.exit(1);
      }
    } else {
      console.log(`\nOpen this URL in a browser signed in to the account you want as "${name}":\n\n  ${login.verificationUrl}\n`);
      console.log(login.codeHint);
      const code = await readSecret("Code: ");
      done = await client.request({ type: "backend.login.submit", id: randomUUID(), loginId: login.loginId, code });
    }
    client.disconnect();
    if ((done.type === "backend.login.submit.result" || done.type === "backend.login.wait.result") && done.ok) {
      console.log(`Signed in. The ${backend} account "${name}" is ready — use it with: codeoid account use <session> ${name}`);
    } else {
      const error =
        done.type === "backend.login.submit.result" || done.type === "backend.login.wait.result"
          ? (done.error ?? "sign-in failed")
          : done.type === "response.error"
            ? done.error
            : done.type;
      console.error(`Error: ${error}`);
      process.exit(1);
    }
  });

account
  .command("add-key <name>")
  .description(
    "Add an API-key account for a backend — the key is asked for without echo (or read from stdin), never taken from the command line. pi takes --key-var per provider key; an endpoint may take headers instead of, or with, a key.",
  )
  .requiredOption(backendOption, backendHelp)
  .option("--base-url <url>", "qwen: the endpoint — a preset (dashscope-intl, dashscope-cn, bailian-plan-intl) or an https URL")
  .option("--header <header>", 'endpoint accounts: extra request header, repeatable: "Name" (value asked for without echo) or "Name: value"', (v: string, prev: string[] = []) => [...prev, v], [] as string[])
  .option("--no-key", "endpoint accounts: headers only, no API key")
  .option("--key-var <name>", "pi: a provider key variable to set (e.g. OPENROUTER_API_KEY), repeatable; its value is asked for", (v: string, prev: string[] = []) => [...prev, v], [] as string[])
  .option("--replace", "replace an existing account of that name")
  .action(
    async (
      name: string,
      o: { backend: string; baseUrl?: string; header: string[]; key: boolean; keyVar: string[]; replace?: boolean },
    ) => {
      try {
        const parsed = parseHeaderFlags(o.header ?? []);
        const secretsAsked = parsed.ask.length + (o.keyVar?.length ?? 0) + (o.key && !o.keyVar?.length ? 1 : 0);
        if (secretsAsked > 1 && !process.stdin.isTTY) {
          throw new Error('With piped input only one secret can be read; pass non-secret headers as "Name: value".');
        }
        const headers = parsed.headers;
        for (const h of parsed.ask) headers[h] = (await readSecret(`Value for header ${h}: `)).trim();
        const env: Record<string, string> = {};
        for (const v of o.keyVar ?? []) env[v] = (await readSecret(`${v}: `)).trim();
        const isPi = (o.keyVar?.length ?? 0) > 0;
        const token = !isPi && o.key ? (await readSecret("API key: ")).trim() : undefined;
        if (!isPi && o.key && !token) throw new Error("no API key entered");
        await accountRequest((id) => ({
          type: "accounts.set",
          id,
          backend: o.backend,
          name,
          kind: isPi ? "api-keys" : "api-key",
          ...(token ? { token } : {}),
          ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(isPi ? { env } : {}),
          ...(o.replace ? { replace: true } : {}),
        }));
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    },
  );

account
  .command("add-gateway <name>")
  .description("Claude: add an Anthropic-compatible gateway account (its token is read from a prompt or stdin, never the command line)")
  .requiredOption("--base-url <url>", "the gateway's base URL (https)")
  .option("--header <header>", 'extra request header, repeatable: "Name" (value asked for without echo — keeps it out of shell history and ps) or "Name: value" for a non-secret one', (v: string, prev: string[] = []) => [...prev, v], [] as string[])
  .action(async (name: string, o: { baseUrl: string; header: string[] }) => {
    let parsed: ReturnType<typeof parseHeaderFlags>;
    try {
      parsed = parseHeaderFlags(o.header ?? []);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(1);
    }
    if (parsed.ask.length > 0 && !process.stdin.isTTY) {
      console.error('A header value can only be asked for on a terminal; with piped input, pipe the token and pass "Name: value".');
      process.exit(1);
    }
    const headers = parsed.headers;
    for (const h of parsed.ask) headers[h] = (await readSecret(`Value for header ${h}: `)).trim();
    const token = (await readSecret("Gateway token: ")).trim();
    await accountRequest((id) => ({
      type: "claude.accounts.set",
      id,
      name,
      kind: "gateway",
      token,
      baseUrl: o.baseUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    }));
  });

account
  .command("add-bedrock <name>")
  .description(
    "Claude: add an Amazon Bedrock account — a bearer token for AWS or a Bedrock-compatible endpoint, with its region, model mappings and telemetry settings. The token is read from a prompt or stdin, or --from-settings, never the command line.",
  )
  .option("--base-url <url>", "a Bedrock-compatible endpoint (https); omit for AWS itself")
  .option(
    "--set <setting>",
    'a setting, repeatable: "NAME=value", or "NAME" to be asked for its value without echo (e.g. OTEL_EXPORTER_OTLP_HEADERS). Names: AWS_REGION, ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL[_NAME], ANTHROPIC_MODEL, CLAUDE_CODE_SKIP_BEDROCK_AUTH, CLAUDE_CODE_ENABLE_TELEMETRY, OTEL_*, …',
    (v: string, prev: string[] = []) => [...prev, v],
    [] as string[],
  )
  .option("--from-settings <file>", "take the token, endpoint and settings from a Claude settings file's env block (e.g. ~/.claude/settings.json); --base-url and --set override it")
  .option("--replace", "replace an existing account of that name")
  .action(async (name: string, o: { baseUrl?: string; set: string[]; fromSettings?: string; replace?: boolean }) => {
    try {
      let fromFile: ReturnType<typeof bedrockFromSettings> = { env: {}, ignored: [] };
      if (o.fromSettings) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(o.fromSettings, "utf8"));
        } catch (err) {
          // Never the parser's message: it quotes the text around the error,
          // which in this file is likely to be a token.
          const code = (err as NodeJS.ErrnoException).code;
          throw new Error(code ? `can't read ${o.fromSettings} (${code})` : `${o.fromSettings} isn't valid JSON`);
        }
        fromFile = bedrockFromSettings(parsed);
        if (fromFile.ignored.length > 0) console.error(`Not taken from ${o.fromSettings} (not Bedrock settings): ${fromFile.ignored.join(", ")}`);
      }
      const parsed = parseSettingFlags(o.set ?? []);
      const secretsAsked = parsed.ask.length + (fromFile.token ? 0 : 1);
      if (secretsAsked > 1 && !process.stdin.isTTY) {
        throw new Error('With piped input only the token can be read; pass the other settings as "NAME=value".');
      }
      const env = { ...fromFile.env, ...parsed.env };
      for (const n of parsed.ask) env[n] = (await readSecret(`${n}: `)).trim();
      const token = fromFile.token ?? (await readSecret("Bedrock bearer token: ")).trim();
      if (!token) throw new Error("no token entered");
      const baseUrl = o.baseUrl ?? fromFile.baseUrl;
      await accountRequest((id) => ({
        type: "accounts.set",
        id,
        backend: "claude",
        name,
        kind: "bedrock",
        token,
        ...(baseUrl ? { baseUrl } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(o.replace ? { replace: true } : {}),
      }));
      // Only the user's own settings file applies to every session.
      if (!process.exitCode && o.fromSettings && resolve(o.fromSettings) === join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json")) {
        console.log(`The same settings in ${o.fromSettings} still apply to every Claude session, whatever its account — remove them from its env block so only "${name}" uses Bedrock.`);
      }
    } catch (err) {
      console.error(`Error: ${(err as Error).message}`);
      process.exitCode = 1;
    }
  });

account
  .command("add-token <name>")
  .description("Claude: add an account from a token you already have: a subscription token (sk-ant-oat01-…, from claude setup-token) or, with --api-key, an Anthropic API key. Read from a prompt or stdin.")
  .option("--api-key", "the token is an Anthropic API key, not a subscription token")
  .action(async (name: string, o: { apiKey?: boolean }) => {
    const token = (await readSecret(o.apiKey ? "Anthropic API key: " : "Subscription token (sk-ant-oat01-…): ")).trim();
    await accountRequest((id) => ({ type: "claude.accounts.set", id, name, kind: o.apiKey ? "api-key" : "subscription", token }));
  });

account
  .command("rm <name>")
  .description("Remove an account (sessions on it refuse to run until switched)")
  .option(backendOption, backendHelp)
  .action((name: string, o: { backend?: string }) => accountRequest((id) => ({ type: "accounts.remove", id, backend: o.backend ?? "claude", name })));

account
  .command("default <name>")
  .description('Set a backend\'s default account — every session on that backend that hasn\'t chosen its own switches on its next turn ("default" = the daemon\'s own environment)')
  .option(backendOption, backendHelp)
  .action((name: string, o: { backend?: string }) => accountRequest((id) => ({ type: "accounts.set_default", id, backend: o.backend ?? "claude", name })));

account
  .command("use <session> [name]")
  .description(
    'Switch a session to account <name> from its next turn, keeping the conversation — for the backend it is on now, or --backend ("default" = the daemon\'s own login; --follow-default = track the backend default)',
  )
  .option("--follow-default", "follow the backend default instead of pinning an account (omit <name>)")
  .option(backendOption, "the backend whose choice to set (default: the session's current backend)")
  .action(async (session: string, name: string | undefined, o: { followDefault?: boolean; backend?: string }) => {
    if ((name === undefined) === !o.followDefault) {
      console.error("Give an account name, or --follow-default — not both.");
      process.exit(1);
    }
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    const sessionId = await client.resolveSessionId(session);
    if (!sessionId) {
      client.disconnect();
      process.exit(1);
    }
    const resp = await client.request({
      type: "session.set_account",
      id: randomUUID(),
      sessionId,
      account: o.followDefault ? null : (name as string),
      ...(o.backend ? { backend: o.backend } : {}),
    });
    client.disconnect();
    if (resp.type === "response.error") {
      console.error(`Error: ${resp.error}`);
      process.exit(1);
    }
    const info = (resp as { data?: SessionInfo }).data;
    const on = o.backend ?? info?.providerId ?? "its backend";
    const effective = o.backend && o.backend !== info?.providerId ? (name ?? "the default") : (info?.effectiveAccount ?? name);
    console.log(`Session "${session}" runs on the ${on} account "${effective}"${o.followDefault ? " (following the default)" : ""} from its next turn${o.backend && o.backend !== info?.providerId ? ` on ${o.backend}` : ""}.`);
  });

// ── OpenAI-compatible endpoints (local LLMs, gateways — openai-endpoints.ts) ──

const endpoint = program
  .command("endpoint")
  .description("OpenAI-compatible model servers (OpenRouter, Groq, Ollama, LM Studio, llama.cpp, vLLM, gateways): each is a backend, oai:<name>; `ls` lists the built-in openai and llamacpp backends with them");

/** The stored endpoint `name`, or undefined when there is none (or the list can't be read: the set then reports why). */
async function storedEndpoint(name: string): Promise<EndpointInfo | undefined> {
  const client = new TerminalClient(loadConfig());
  try {
    await client.connect();
    const resp = await client.request({ type: "endpoints.list", id: randomUUID() });
    return resp.type === "endpoints.result" ? resp.endpoints.find((e) => e.name === name) : undefined;
  } catch {
    return undefined;
  } finally {
    client.disconnect();
  }
}

/** Run one endpoint request against the daemon; print the list it answers with. */
async function endpointRequest(build: (id: string) => ClientMessage, opts?: { builtins?: boolean }): Promise<DaemonMessage | undefined> {
  const config = loadConfig();
  const client = new TerminalClient(config);
  await client.connect();
  const resp = await client.request(build(randomUUID()));
  client.disconnect();
  if (resp.type === "response.error") {
    console.error(`Error: ${resp.error}`);
    process.exitCode = 1;
    return undefined;
  }
  if (resp.type === "endpoints.result") console.log(formatEndpoints(resp.endpoints, opts?.builtins ? (resp.builtins ?? []) : []));
  return resp;
}

function printTestResult(resp: DaemonMessage | undefined): void {
  if (!resp || resp.type !== "endpoints.test.result") return;
  if (!resp.ok) {
    console.error(`✗ ${resp.error ?? "the endpoint did not answer"}`);
    process.exitCode = 1;
    return;
  }
  const notChat = new Set(resp.notChat ?? []);
  const models = (resp.models ?? []).filter((m) => !notChat.has(m));
  console.log(`✓ answered in ${resp.latencyMs ?? "?"} ms — ${models.length} chat model${models.length === 1 ? "" : "s"}${resp.contextWindow ? `, context ${resp.contextWindow} tokens` : ""}`);
  for (const m of models.slice(0, 30)) console.log(`    ${m}`);
  if (models.length > 30) console.log(`    … and ${models.length - 30} more`);
  if (notChat.size) console.log(`  not for chat (not offered): ${[...notChat].join(", ")}`);
  if (resp.notServed?.length) {
    console.log(`  configured, not listed by the server: ${resp.notServed.join(", ")}`);
    console.log("    still offered, marked (a gateway can serve an alias it doesn't list); remove any it no longer serves: codeoid endpoint set <name> … --model <id>");
  }
}

const collect = (v: string, prev: string[] = []) => [...prev, v];
const TRUST_HEAD_HELP = (when: string) =>
  `${when}you vouch for each watched branch's head as it is now — it and everything beneath it are trusted, so later merges by trusted logins are judged from it (recorded in the watch's history and the audit log, with who put the head there). <branch>=<sha> (repeatable, the commit's full id: a prefix is refused) vouches for that branch only while its head is still that commit, and for nothing if it moved — the refusal names the full id the head is now`;

endpoint
  .command("templates")
  .description("The servers --template knows: base URL, key, notes")
  .action(() => {
    console.log(formatTemplates(ENDPOINT_TEMPLATES));
  });

endpoint
  .command("ls")
  .description("List endpoints (never a key or header value)")
  .action(async () => {
    await endpointRequest((id) => ({ type: "endpoints.list", id }), { builtins: true });
  });

endpoint
  .command("set <name>")
  .alias("add")
  .description(
    "Add an endpoint, or change one. Fields you leave out keep their stored values — the key and headers only while the base URL stays on the same server (scheme, host, port); moving it elsewhere needs --key/--clear-key and --header/--clear-headers. Key and header values are asked for without echo, never taken from the command line",
  )
  .option("--template <id>", "start a NEW endpoint from a known server: openai, openrouter, groq, together, deepseek, fireworks, mistral, ollama, lmstudio, llamacpp, vllm (see: codeoid endpoint templates)")
  .option("--base-url <url>", "the OpenAI-compatible base URL, usually ending in /v1 (https, or http for localhost / a private network); a --template gives one, and an existing endpoint keeps its own")
  .option("--display-name <label>", "label in pickers")
  .option("--flavor <flavor>", "openai | llamacpp (llama-server: live context window from /props, strict tool schemas)")
  .option("--model <id[:context[:maxTokens]]>", "a model to offer first, with its settings, repeatable (e.g. qwen3-coder:128k): a context window and output cap by id. Pickers also offer every other chat model the server lists", collect, [] as string[])
  .option("--default-model <id>", "the model new sessions use")
  .option("--context <tokens>", "context window for models without their own (e.g. 32k)")
  .option("--key", "set the API key (asked for without echo, or read from stdin)")
  .option("--clear-key", "remove the stored API key")
  .option("--header <header>", 'extra request header, repeatable: "Name" (value asked for without echo) or "Name: value" for a non-secret one; replaces all stored headers', collect, [] as string[])
  .option("--clear-headers", "remove all stored headers")
  .option("--mcp <servers>", "external MCP servers offered: all | none | name,name")
  .option("--no-stream-usage", "don't send stream_options.include_usage (for servers that reject it)")
  .option("--strict-tools", "make tool schemas strict (default for llamacpp)")
  .option("--no-strict-tools", "send tool schemas unchanged")
  .option("--max-tokens-field <field>", "max_tokens | max_completion_tokens")
  .action(
    async (
      name: string,
      o: {
        template?: string;
        baseUrl?: string;
        displayName?: string;
        flavor?: string;
        model: string[];
        defaultModel?: string;
        context?: string;
        key?: boolean;
        clearKey?: boolean;
        header: string[];
        clearHeaders?: boolean;
        mcp?: string;
        streamUsage?: boolean;
        strictTools?: boolean;
        maxTokensField?: string;
      },
    ) => {
      try {
        const template = o.template === undefined ? undefined : endpointTemplate(o.template);
        if (o.template !== undefined && !template) {
          throw new Error(`no template "${o.template}": ${ENDPOINT_TEMPLATES.map((t) => t.id).join(", ")}`);
        }
        // A template fills a NEW endpoint; an existing one keeps what is stored unless a flag says otherwise.
        const existing = await storedEndpoint(name);
        if (existing && template) {
          console.log(`"${name}" exists: --template only fills a new endpoint, so its stored settings are kept (pass flags to change them).`);
        }
        const fill = existing ? undefined : template;
        const baseUrl = o.baseUrl ?? existing?.baseUrl ?? (fill?.baseUrl || undefined);
        if (!baseUrl) throw new Error(fill ? `the ${fill.name} template needs --base-url` : "give --base-url, or --template");
        const flavor = (o.flavor as EndpointFlavor | undefined) ?? fill?.flavor;
        // A flavor change brings that flavor's defaults with it, as the web editor does: llama-server
        // rejects loose tool schemas, and a small local context can't carry every MCP server.
        const flavorMoved = !!existing && flavor !== undefined && flavor !== existing.flavor;
        if (o.key && o.clearKey) throw new Error("--key and --clear-key don't go together");
        if (o.header?.length && o.clearHeaders) throw new Error("--header and --clear-headers don't go together");
        if (o.flavor !== undefined && o.flavor !== "openai" && o.flavor !== "llamacpp") throw new Error("--flavor is openai or llamacpp");
        if (o.maxTokensField !== undefined && o.maxTokensField !== "max_tokens" && o.maxTokensField !== "max_completion_tokens") {
          throw new Error("--max-tokens-field is max_tokens or max_completion_tokens");
        }
        const models = parseModelFlags(o.model ?? []);
        const parsedHeaders = parseHeaderFlags(o.header ?? []);
        if ((parsedHeaders.ask.length > 0 || o.key) && !process.stdin.isTTY && parsedHeaders.ask.length + (o.key ? 1 : 0) > 1) {
          throw new Error('With piped input only one secret can be read (the key); pass non-secret headers as "Name: value".');
        }
        const headers = parsedHeaders.headers;
        for (const h of parsedHeaders.ask) headers[h] = (await readSecret(`Value for header ${h}: `)).trim();
        const apiKey = o.key ? (await readSecret("API key: ")).trim() : o.clearKey ? null : undefined;
        if (o.key && !apiKey) throw new Error("no API key entered — use --clear-key to remove one");
        const mcpServers =
          o.mcp === undefined ? undefined : o.mcp === "all" ? ("all" as const) : o.mcp === "none" ? [] : o.mcp.split(",").map((x) => x.trim()).filter(Boolean);
        const resp = await endpointRequest((id) => ({
          type: "endpoints.set",
          id,
          name,
          baseUrl,
          ...(o.displayName !== undefined ? { displayName: o.displayName } : fill && fill.id !== "custom" ? { displayName: fill.name } : {}),
          ...(flavor ? { flavor } : {}),
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(o.header?.length ? { headers } : o.clearHeaders ? { headers: {} } : {}),
          ...(models.length ? { models } : {}),
          ...(o.defaultModel ? { defaultModel: o.defaultModel } : {}),
          ...(o.context ? { contextWindow: parseTokens(o.context) } : {}),
          ...(mcpServers !== undefined ? { mcpServers } : flavorMoved && flavor === "llamacpp" ? { mcpServers: [] } : {}),
          ...(o.streamUsage === false ? { streamUsage: false } : {}),
          ...(o.strictTools !== undefined ? { strictToolSchemas: o.strictTools } : flavorMoved ? { strictToolSchemas: flavor === "llamacpp" } : {}),
          ...(o.maxTokensField
            ? { maxTokensField: o.maxTokensField as "max_tokens" | "max_completion_tokens" }
            : fill?.maxTokensField
              ? { maxTokensField: fill.maxTokensField }
              : {}),
        }));
        if (!process.exitCode) {
          const saved = resp?.type === "endpoints.result" ? resp.endpoints.find((e) => e.name === name) : undefined;
          if (fill?.key === "required" && saved && !saved.hasApiKey) {
            console.log(`${fill.name} needs an API key: codeoid endpoint set ${name} --key${fill.keyUrl ? `  (get one at ${fill.keyUrl})` : ""}`);
          }
          console.log(`Use it with: codeoid new <session> <dir> --provider oai:${name}`);
        }
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    },
  );

endpoint
  .command("rm <name>")
  .description("Remove an endpoint (sessions on it refuse to run until switched to another backend)")
  .action(async (name: string) => {
    await endpointRequest((id) => ({ type: "endpoints.remove", id, name }));
  });

endpoint
  .command("test [name]")
  .description("Check an endpoint answers and list its models — a stored one, or a draft with --base-url")
  .option("--base-url <url>", "test this URL (with a stored endpoint's key and headers when <name> is given and the URL is on the same server)")
  .option("--key", "test with an API key (asked for without echo)")
  .option("--no-stored-key", "test without the stored API key")
  .option("--no-stored-headers", "test without the stored headers")
  .action(async (name: string | undefined, o: { baseUrl?: string; key?: boolean; storedKey?: boolean; storedHeaders?: boolean }) => {
    if (!name && !o.baseUrl) {
      console.error("Give an endpoint name, or --base-url.");
      process.exitCode = 1;
      return;
    }
    const apiKey = o.key ? (await readSecret("API key: ")).trim() : o.storedKey === false ? null : undefined;
    printTestResult(
      await endpointRequest((id) => ({
        type: "endpoints.test",
        id,
        ...(name ? { name } : {}),
        ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
        ...(apiKey !== undefined && apiKey !== "" ? { apiKey } : {}),
        // Explicit, so a draft on another server can be tested (stored ones stay home).
        ...(o.storedHeaders === false ? { headers: {} } : {}),
      })),
    );
  });

endpoint
  .command("import-pi")
  .description("Add the OpenAI-compatible providers from pi's models.json as endpoints ($VAR keys are resolved from this shell; !command keys are not run)")
  .option("--file <path>", "models.json to read (default: $PI_CODING_AGENT_DIR/models.json, else ~/.pi/agent/models.json)")
  .option("--replace", "overwrite endpoints that already exist with the same name")
  .option("--dry-run", "show what would be imported, change nothing")
  .action(async (o: { file?: string; replace?: boolean; dryRun?: boolean }) => {
    const file = o.file ?? join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "models.json");
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      console.error(`Error: can't read ${file}: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }
    const { entries, skipped } = importPiModels(json, process.env);
    for (const s of skipped) console.log(`  skip ${s.provider}: ${s.reason}`);
    if (entries.length === 0) {
      console.log(`No OpenAI-compatible providers in ${file}.`);
      return;
    }
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    try {
      const listed = await client.request({ type: "endpoints.list", id: randomUUID() });
      const existing = new Set(listed.type === "endpoints.result" ? listed.endpoints.map((e) => e.name) : []);
      for (const { endpoint: e, warnings } of entries) {
        const label = `${e.name} → ${e.baseUrl} (${e.models?.length ?? 0} models)`;
        if (existing.has(e.name) && !o.replace) {
          console.log(`  keep ${label}: already exists (--replace to overwrite)`);
          continue;
        }
        for (const w of warnings) console.log(`  ! ${e.name}: ${w}`);
        if (o.dryRun) {
          console.log(`  would add ${label}`);
          continue;
        }
        const resp = await client.request({ type: "endpoints.set", id: randomUUID(), ...e });
        if (resp.type === "response.error") {
          console.error(`  ✗ ${e.name}: ${resp.error}`);
          process.exitCode = 1;
        } else {
          console.log(`  ✓ ${label}`);
        }
      }
    } finally {
      client.disconnect();
    }
  });

program
  .command("new <name> [workdir]")
  .description("Create a new agent session. With --worktree, auto-spawns a git worktree.")
  .option(
    "--worktree <branch>",
    "Create a git worktree for <branch> and run the session there. Requires being inside a git repo (or pass --repo).",
  )
  .option(
    "--repo <path>",
    "Path to the source git repo (defaults to current directory when --worktree is set).",
  )
  .option(
    "--worktree-dir <path>",
    "Override the worktree directory (default: <repo>.wt-<branch>).",
  )
  .option(
    "--provider <id>",
    "Agent backend for this session (claude | codex | gemini-cli | antigravity | pi | openai | gemini). Default: the daemon's default.",
  )
  .option(
    "--account <name>",
    "Account to run this session on, for its backend (see `codeoid account ls`). Default: that backend's default account.",
  )
  .option(
    "--model <id>",
    "Model for this session (validated against --provider). Omitted with --pack/--pack-role, the model resolves through the role's binding chain (config override → role pin → tier map).",
  )
  .option(
    "--effort <level>",
    "Thinking effort: off | minimal | low | medium | high | xhigh | max, or default for the backend's own (omitted: session.defaultEffort, else the backend's own). Change it later with /effort.",
  )
  .option(
    "--sandbox <provider>",
    "OS sandbox for its commands: auto (bubblewrap on Linux, Seatbelt on macOS) | bwrap | seatbelt | docker | off. Default: sandbox.provider. off needs session:approve.",
  )
  .option("--network <mode>", "What a sandboxed command may reach: on | off | allowlist (with --allow-host). Default: sandbox.network.")
  .option("--allow-host <host>", "A host the allowlist lets through, repeatable (example.com, *.example.com).", (v: string, p: string[] = []) => [...p, v], [] as string[])
  .option("--docker-socket", "Let the session's sandboxed commands reach the container runtime (testcontainers, docker run). Docker access can reach the whole machine; needs session:approve. Default: sandbox.docker.socket.")
  .option("--add-dir <dir>", "Another directory its sandboxed commands may write (a second repository), repeatable; treated as a workspace. Needs session:approve (docs/sandbox.md, Working across repositories).", (v: string, p: string[] = []) => [...p, v], [] as string[])
  .option("--project-root <dir>", "Where its sandboxed commands may read other repositories, read-only, repeatable; replaces sandbox.projectRoots (@parent = the repository's parent, the default).", (v: string, p: string[] = []) => [...p, v], [] as string[])
  .option("--no-project-roots", "No project root: its commands read only the workspace (and the toolchains the sandbox shows)")
  .option(
    "--workstream <id>",
    "Home workstream (docs/workstreams-design.md): decides the session's servers, credentials and defaults. Default: the folder's (`codeoid workstream match <dir>`), else the configured default.",
  )
  .option("--override", "with --workstream: confirm it past the folder's own exclusive workstream without asking (needs session:approve)")
  .option(
    "--ref <workstream[:dir]>",
    "Another workstream the session may read: its folders read-only (or only <dir>) and its memory, repeatable. By its share policy: open, ask (needs session:approve), closed (refused).",
    (v: string, p: string[] = []) => [...p, v],
    [] as string[],
  )
  .option(
    "--pack <id>",
    "Activate an installed SDLC pack on the session (inject its constitution, expose its skills/subagents). With --collaborate, the collaboration ADOPTS the pack: role names bind strictly to the pack's declared roles.",
  )
  .option(
    "--pack-role <role>",
    "Run the session under a capability role the pack declares (e.g. reviewer = read-only). Requires --pack; not valid with --collaborate.",
  )
  .option(
    "--collaborate <goal>",
    "Make this a collaborative session working <goal> with several role-children on their own backends. Requires at least one --role, including an orchestrator.",
  )
  .option(
    "--role <spec>",
    'Role→backend binding, repeatable: "name:provider[:model][*count][+reads=a,b][+writes=c]" (e.g. orchestrator:claude, reasoning:openai:gpt-5-codex, review:gemini*3, search:claude+reads=spec+writes=research). reads/writes override the role\'s default blackboard scope; "+reads=" declares none. Requires --collaborate.',
    (value: string, previous: string[] = []) => [...previous, value],
    [] as string[],
  )
  .action(
    async (
      name: string,
      workdir: string | undefined,
      opts: {
        worktree?: string;
        repo?: string;
        worktreeDir?: string;
        provider?: string;
        account?: string;
        model?: string;
        effort?: string;
        pack?: string;
        packRole?: string;
        collaborate?: string;
        role: string[];
        sandbox?: string;
        network?: string;
        allowHost: string[];
        dockerSocket?: boolean;
        addDir: string[];
        projectRoot: string[];
        projectRoots?: boolean;
        workstream?: string;
        override?: boolean;
        ref: string[];
      },
    ) => {
      const config = loadConfig();
      let references: Array<{ workstream: string; paths?: string[] }>;
      try {
        references = referenceFlags(opts.ref);
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
      if (opts.override && !opts.workstream) {
        console.error("--override confirms a --workstream choice; give one (codeoid workstream match <dir> shows the folder's).");
        process.exit(1);
      }
      let sandbox: SessionSandboxSetting | undefined;
      try {
        sandbox = sandboxSettingFromFlags(opts);
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
      let resolvedWorkdir = workdir;
      if (opts.worktree) {
        const { createWorktree } = await import("./worktree.js");
        resolvedWorkdir = await createWorktree({
          branch: opts.worktree,
          repo: opts.repo ?? process.cwd(),
          workdir: opts.worktreeDir,
        });
        console.log(`[codeoid] worktree ready: ${resolvedWorkdir}`);
      }
      if (!resolvedWorkdir) {
        console.error("workdir is required (pass as argument or use --worktree).");
        process.exit(1);
      }

      // Collaborative session (docs/collaborative-session-design.md). Parsed
      // here for a fast, local error; the daemon re-validates the semantics
      // (provider registered, exactly one orchestrator, claude-only
      // orchestrator in v1) so the CLI and the wire path fail identically.
      let collaboration: CollaborationConfig | undefined;
      const roleSpecs = opts.role ?? [];
      if (opts.collaborate) {
        if (roleSpecs.length === 0) {
          console.error(
            '--collaborate requires at least one --role (e.g. --role orchestrator:claude --role review:gemini*3).',
          );
          process.exit(1);
        }
        try {
          collaboration = {
            goal: opts.collaborate,
            roles: roleSpecs.map(parseRoleSpec),
          };
        } catch (e) {
          console.error(e instanceof Error ? e.message : String(e));
          process.exit(1);
        }
      } else if (roleSpecs.length > 0) {
        console.error("--role requires --collaborate <goal>.");
        process.exit(1);
      }

      let effort: EffortLevel | null | undefined;
      if (opts.effort) {
        try {
          effort = parseEffort(opts.effort); // "default" = the backend's own, not session.defaultEffort
        } catch (e) {
          console.error(`--effort: ${e instanceof Error ? e.message : String(e)}`);
          process.exit(1);
        }
      }
      const client = new TerminalClient(config);
      await client.connect();
      await client.createSession(name, resolvedWorkdir, {
        providerId: opts.provider,
        model: opts.model,
        ...(effort !== undefined ? { effort } : {}),
        account: opts.account,
        pack: opts.pack,
        packRole: opts.packRole,
        collaboration,
        ...(sandbox ? { sandbox } : {}),
        ...(opts.workstream ? { workstream: opts.workstream } : {}),
        ...(references.length > 0 ? { references } : {}),
        confirmOverride: async (warning: string) => {
          console.error(warning);
          return confirmOnTerminal("Start it anyway? [y/N] ", opts.override, "Not started: pass --override to confirm without a terminal.");
        },
      });
      client.disconnect();
    },
  );

/** `--ref acme`, `--ref acme:~/Workspace/acme-api` → references, one per workstream (folders gathered). */
export function referenceFlags(flags: readonly string[]): Array<{ workstream: string; paths?: string[] }> {
  const out = new Map<string, { workstream: string; paths?: string[]; whole: boolean }>();
  for (const f of flags) {
    const at = f.indexOf(":");
    const workstream = (at < 0 ? f : f.slice(0, at)).trim();
    const dir = at < 0 ? "" : f.slice(at + 1).trim();
    if (!workstream) throw new Error(`--ref ${f}: name a workstream (--ref <workstream>[:<dir>])`);
    const cur = out.get(workstream) ?? { workstream, whole: false };
    if (!dir) cur.whole = true;
    else cur.paths = [...(cur.paths ?? []), dirFlag(dir)];
    out.set(workstream, cur);
  }
  return [...out.values()].map((r) => (r.whole || !r.paths ? { workstream: r.workstream } : { workstream: r.workstream, paths: r.paths }));
}

/** A directory as the daemon keeps it: `~` left to it (its home), a relative one this shell's. */
function dirFlag(d: string): string {
  return d === "~" || d.startsWith("~/") || isAbsolute(d) ? d : resolve(process.cwd(), d);
}

/**
 * A session's sandbox setting from `--sandbox` / `--network` / `--allow-host` / `--[no-]docker-socket`
 * (#448) and `--add-dir` / `--project-root` / `--no-project-roots`; undefined when none is given.
 */
function sandboxSettingFromFlags(o: { sandbox?: string; network?: string; allowHost?: string[]; dockerSocket?: boolean; addDir?: string[]; projectRoot?: string[]; projectRoots?: boolean }): SessionSandboxSetting | undefined {
  const out: SessionSandboxSetting = {};
  if (o.addDir && o.addDir.length > 0) out.addedDirs = o.addDir.map(dirFlag);
  if (o.projectRoots === false) {
    if (o.projectRoot && o.projectRoot.length > 0) throw new Error("--no-project-roots and --project-root don't go together");
    out.projectRoots = [];
  } else if (o.projectRoot && o.projectRoot.length > 0) {
    out.projectRoots = o.projectRoot.map((r) => (r === "@parent" ? r : dirFlag(r)));
  }
  if (o.sandbox) out.provider = o.sandbox;
  if (o.network) {
    if (o.network !== "on" && o.network !== "off" && o.network !== "allowlist") throw new Error("--network is on, off or allowlist");
    out.network = o.network;
  }
  if (o.allowHost && o.allowHost.length > 0) {
    if (out.network && out.network !== "allowlist") throw new Error("--allow-host goes with --network allowlist");
    out.network = "allowlist";
    out.allowedHosts = o.allowHost;
  }
  if (o.dockerSocket !== undefined) out.dockerSocket = o.dockerSocket;
  return Object.keys(out).length > 0 ? out : undefined;
}

const sandboxCmd = program
  .command("sandbox")
  .description("The OS sandbox agents' commands run in (docs/sandbox.md): see what this daemon has, or change a session's");

sandboxCmd
  .command("providers")
  .description("List the sandbox providers, whether each runs here, and the default")
  .action(async () => {
    const client = new TerminalClient(loadConfig());
    await client.connect();
    await client.sandboxProviders();
    client.disconnect();
  });

sandboxCmd
  .command("set <session> [provider]")
  .description("Change a session's sandbox: auto | bwrap | seatbelt | docker | off, and/or --network, --docker-socket. Turning it off or widening it (Docker access included) is asked of the owner on the session")
  .option("--network <mode>", "on | off | allowlist")
  .option("--allow-host <host>", "a host the allowlist lets through, repeatable", (v: string, p: string[] = []) => [...p, v], [] as string[])
  .option("--docker-socket", "let its commands reach the container runtime (Docker access can reach the whole machine)")
  .option("--no-docker-socket", "take Docker access away")
  .action(async (session: string, provider: string | undefined, o: { network?: string; allowHost: string[]; dockerSocket?: boolean }) => {
    let setting: SessionSandboxSetting | undefined;
    try {
      setting = sandboxSettingFromFlags({ ...(provider ? { sandbox: provider } : {}), ...o });
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
    if (!setting) {
      console.error("Give a provider (auto | bwrap | seatbelt | docker | off), --network or --[no-]docker-socket.");
      process.exit(1);
    }
    const client = new TerminalClient(loadConfig());
    await client.connect();
    await client.setSandbox(session, setting);
    client.disconnect();
  });

const sandboxGitCmd = sandboxCmd
  .command("git")
  .description("The git gateway (docs/git-gateway-design.md): agents' own git fetch and push reach remotes you connect, with your existing credentials, which never enter the sandbox");

sandboxGitCmd
  .command("connect [dir]")
  .description(
    "Connect a repository's remote for agents in your sandboxed sessions: they may fetch from it and push branches of their own (never a protected branch, main and master unless sandbox.push.protectedBranches says otherwise, nor its default branch; no force, no deletes, no tags), with your ssh key or your git credential for it (read once, now), or --token. Proved to work first. A pushed branch runs the repository's CI with its secrets",
  )
  .option("--remote <name>", "the remote (default: origin)")
  .option("--url <url>", "the remote's URL, instead of a repository and remote")
  .option("--token", "use a dedicated token for an https remote (user:token, or the token), read from the terminal or stdin")
  .option("--pull-requests", "also let agents open pull requests from the branches they push, as you, and read their checks (github.com only): with your git credential for an https remote, or a GitHub token asked for (an ssh remote needs one)")
  .option("--api-token", "with --pull-requests: ask for a GitHub token for them, though the https remote has a credential")
  .option("--yes", "connect a repository's remote without asking to confirm its URL (needed without a terminal)")
  .action(async (dir: string | undefined, o: { remote?: string; url?: string; token?: boolean; pullRequests?: boolean; apiToken?: boolean; yes?: boolean }) => {
    if (o.apiToken && !o.pullRequests) {
      console.error("--api-token goes with --pull-requests.");
      process.exit(1);
    }
    const client = new TerminalClient(loadConfig());
    await client.connect();
    // Asked first: a push URL connected below uses it too.
    const token = o.token ? (await readSecret("Token (user:token, or the token): ")).trim() : undefined;
    if (o.token && !token) {
      console.error("No token given: nothing connected.");
      process.exit(1);
    }
    let url = o.url;
    if (!url) {
      // The URL a repository's config names is shown, and confirmed, before anything is connected.
      const found = await client.sandboxGitResolve(resolve(dir ?? "."), o.remote);
      if (!found) return client.disconnect();
      console.log(`This connects ${found.url}${found.writtenAs ? ` (the repository says ${found.writtenAs}; your git config rewrites it to this)` : ""}${found.connected ? " (connected already: connecting again refreshes it)" : ""} for agents in your sandboxed sessions.`);
      if (!(await confirmOnTerminal("Connect it? [y/N] ", o.yes, "Not connected: pass --yes to connect without a terminal to confirm in, or name it with --url."))) return client.disconnect();
      url = found.rawUrl;
      // Your git pushes elsewhere (pushInsteadOf): agents' pushes go there, so that is connected too, when asked.
      if (found.rawPushUrl && found.pushUrl) {
        console.log(`Your git pushes it to ${found.pushUrl} (pushInsteadOf): agents' pushes go there.`);
        // Never with --token's token: it may be another host's (or an ssh URL); it's connected with its own.
        if (token) console.log(`  Connect it with its own token: codeoid sandbox git connect --url ${found.pushUrl} --token`);
        else if (await confirmOnTerminal("Connect that too? [y/N] ", o.yes, "")) await client.sandboxGitConnect("connect", { url: found.rawPushUrl });
      }
    }
    const needsApiToken = o.pullRequests && (o.apiToken || !/^https:/i.test(url));
    if (token && needsApiToken && !process.stdin.isTTY) {
      console.error("Two tokens can't be read from one pipe: connect with --token first, then again with --pull-requests --api-token.");
      process.exit(1);
    }
    let apiToken: string | undefined;
    if (needsApiToken) {
      console.log("Pull requests need a GitHub token: a fine-grained one for that repository alone, with Pull requests (read and write), Contents, Commit statuses and Actions (read). They are opened as the account it belongs to.");
      apiToken = (await readSecret("GitHub token for pull requests: ")).trim();
      if (!apiToken) {
        console.error("No token given: nothing connected.");
        process.exit(1);
      }
    }
    await client.sandboxGitConnect("connect", { url, ...(token ? { token } : {}), ...(o.pullRequests ? { pullRequests: true } : {}), ...(apiToken ? { apiToken } : {}) });
    client.disconnect();
  });

sandboxGitCmd
  .command("disconnect [dir]")
  .description("Take a connected remote back: agents' git no longer reaches it (a kept credential is deleted)")
  .option("--remote <name>", "the remote (default: origin)")
  .option("--url <url>", "the remote's URL, instead of a repository and remote")
  .action(async (dir: string | undefined, o: { remote?: string; url?: string }) => {
    const client = new TerminalClient(loadConfig());
    await client.connect();
    await client.sandboxGitConnect("disconnect", { ...(o.url ? { url: o.url } : { path: resolve(dir ?? ".") }), ...(o.remote ? { remote: o.remote } : {}) });
    client.disconnect();
  });

sandboxGitCmd
  .command("ls")
  .description("List the remotes you connected for agents")
  .action(async () => {
    const client = new TerminalClient(loadConfig());
    await client.connect();
    await client.sandboxGitConnect("list", {});
    client.disconnect();
  });

for (const action of ["add", "remove"] as const) {
  sandboxCmd
    .command(`${action} <session> <dir>`)
    .description(
      action === "add"
        ? "Let a session's sandboxed commands write another directory (a second repository), as its workspace: asked of its owner on the session; from its next turn"
        : "Take a directory the session was given to write away again (from its next turn)",
    )
    .action(async (session: string, dir: string) => {
      const client = new TerminalClient(loadConfig());
      await client.connect();
      await client.sandboxDir(session, action, dirFlag(dir));
      client.disconnect();
    });
}

program
  .command("attach <session>")
  .description(
    "Attach to a session by id or name (interactive streaming). Use 'conductor' to open the fleet supervisor (created on first use).",
  )
  .action(async (session: string) => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    // Interactive: render provider dialogs (and get pending ones on attach).
    await client.connect({ capabilities: [CAPABILITIES.UI_DIALOGS] });
    await client.attachSession(session);
  });

program
  .command("tui")
  .description("Interactive multi-session cockpit (Ink-based TUI)")
  .action(async () => {
    const config = loadConfig();
    const { startTui } = await import("./tui/index.js");
    await startTui(config);
  });

program
  .command("send <session> <message...>")
  .description("Send a message to a session")
  .action(async (session: string, messageParts: string[]) => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.sendMessage(session, messageParts.join(" "));
    client.disconnect();
  });

program
  .command("open <session> <file>")
  .description("Show a file from a session's workdir: an image (PNG, JPEG, GIF, WebP) in your system's viewer; any file with --output or --stdout")
  .option("-o, --output <path>", "save a copy here instead of opening it")
  .option("--stdout", "write the file's bytes to stdout")
  .option("-f, --force", "with --output, replace a file already there; with --stdout, write to a terminal too")
  .action(async (session: string, file: string, o: { output?: string; stdout?: boolean; force?: boolean }) => {
    if (o.output && o.stdout) {
      console.error("--output and --stdout don't go together");
      process.exit(1);
    }
    await withClient((c) => c.openSessionFile(session, file, o));
  });

program
  .command("interrupt <session>")
  .description("Interrupt a running agent")
  .action(async (session: string) => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.interruptSession(session);
    client.disconnect();
  });

program
  .command("turns <session>")
  .description("List a session's turns, numbered — the N that `fork --at N` and /fork N take")
  .action(async (session: string) => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.listTurns(session);
    client.disconnect();
  });

program
  .command("fork <session>")
  .description("Fork a session into a new one — from its latest point, or after prompt N (with the files as they were then)")
  .option("--at <n>", "fork after prompt N (1 = the first)")
  .option("--backend <id>", "continue on another backend")
  .option("--shared", "share the parent's folder instead of a new git worktree")
  .option("--name <name>", "name for the fork")
  .action(async (session: string, o: { at?: string; backend?: string; shared?: boolean; name?: string }) => {
    const at = o.at !== undefined ? Number(o.at) : undefined;
    if (at !== undefined && (!Number.isInteger(at) || at < 1)) {
      console.error("--at takes a prompt number (1 = the first)");
      process.exit(1);
    }
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.forkSession(session, {
      ...(at !== undefined ? { at } : {}),
      ...(o.backend ? { backend: o.backend } : {}),
      ...(o.shared ? { shared: true } : {}),
      ...(o.name ? { name: o.name } : {}),
    });
    client.disconnect();
  });

const compare = program
  .command("compare")
  .description("Run one prompt on 2–4 backends side by side (each a fork in its own git worktree), then keep the best");

compare
  .command("run <session> <prompt...>")
  .description("Fork one branch per backend from this session (or after prompt N), send each the prompt, show the results")
  .requiredOption("--with <backends>", "2–4 backends, comma-separated; backend:model picks a model (e.g. claude,codex:gpt-5.5)")
  .option("--at <n>", "compare from after prompt N (with the files as they were then)")
  .option("--no-wait", "start the branches and return; see them later with `compare show`")
  .action(async (session: string, words: string[], o: { with: string; at?: string; wait: boolean }) => {
    const targets = parseTargets(o.with);
    if ("error" in targets) {
      console.error(targets.error);
      process.exit(1);
    }
    const at = o.at !== undefined ? Number(o.at) : undefined;
    if (at !== undefined && (!Number.isInteger(at) || at < 1)) {
      console.error("--at takes a prompt number (1 = the first)");
      process.exit(1);
    }
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.compareRun(session, targets, words.join(" "), {
      ...(at !== undefined ? { at } : {}),
      wait: o.wait,
    });
    client.disconnect();
  });

compare
  .command("show <id>")
  .description("A comparison's branches side by side (id or its first characters)")
  .option("--wait", "wait for every branch to finish first")
  .action(async (id: string, o: { wait?: boolean }) => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.compareShow(id, { wait: o.wait === true });
    client.disconnect();
  });

compare
  .command("ls <session>")
  .description("A session's comparisons, newest first")
  .action(async (session: string) => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.compareList(session);
    client.disconnect();
  });

compare
  .command("keep <id> <branch>")
  .description("Keep branch N as the continuation; --discard-others destroys the rest")
  .option("--discard-others", "destroy the other branches")
  .action(async (id: string, branch: string, o: { discardOthers?: boolean }) => {
    const n = Number(branch);
    if (!Number.isInteger(n) || n < 1) {
      console.error("<branch> is the number shown next to it (1 = the first)");
      process.exit(1);
    }
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.compareKeep(id, n, o.discardOthers === true);
    client.disconnect();
  });

program
  .command("undo <session> [args...]")
  .description("Take back the last message (the agent forgets it); 'files' previews restoring the files, 'files yes' does it")
  .action(async (session: string, args: string[]) => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.undoSession(session, args ?? []);
    client.disconnect();
  });

const skill = program
  .command("skill")
  .description("Pre-approve commands that installed skills declare (for unattended runs like `pipeline run`)");

for (const [verb, allowed] of [["allow", true], ["deny", false]] as const) {
  skill
    .command(`${verb} <command>`)
    .description(
      allowed
        ? "Allow a skill-declared command (exactly as in the skill's !`…`) to run in this workdir without asking"
        : "Remember a refusal for a skill-declared command in this workdir",
    )
    .option("--workdir <dir>", "Workspace the grant applies to (default: current directory)")
    .action(async (command: string, opts: { workdir?: string }) => {
      const config = loadConfig();
      const client = new TerminalClient(config);
      await client.connect();
      await client.skillGrant(command, opts.workdir ?? process.cwd(), allowed);
      client.disconnect();
    });
}

program
  .command("approve <session>")
  .description("Approve a pending permission request or yes/no question")
  .option("--deny", "Deny instead of approve")
  .option("--pick <n>", "which waiting tool call, when several are (1 = the oldest)")
  .option("--id <approvalId>", "which waiting tool call, by the id shown — stable, unlike --pick, for scripts")
  .option("--yes", "approve without asking to confirm (needed without a terminal)")
  .option("--save <scope>", "approve, and keep it as a rule for this session or repository (session | repository)")
  .action(async (session: string, opts: { deny?: boolean; pick?: string; id?: string; yes?: boolean; save?: string }) => {
    const pick = opts.pick !== undefined ? Number(opts.pick) : undefined;
    if (opts.save !== undefined && opts.save !== "session" && opts.save !== "repository") {
      console.error("--save takes session or repository");
      process.exit(1);
    }
    if (opts.save !== undefined && opts.deny) {
      console.error("--save keeps an approval; it can't go with --deny");
      process.exit(1);
    }
    if (pick !== undefined && (!Number.isInteger(pick) || pick < 1)) {
      console.error("--pick takes a number (1 = the oldest waiting)");
      process.exit(1);
    }
    if (opts.id !== undefined && opts.id.trim() === "") {
      // An unset $ID in a script must not fall back to "the oldest waiting".
      console.error("--id needs an approval id");
      process.exit(1);
    }
    if (pick !== undefined && opts.id !== undefined) {
      console.error("--pick and --id both choose the call — give one");
      process.exit(1);
    }
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.approveSession(session, !opts.deny, {
      ...(pick !== undefined ? { pick } : {}),
      ...(opts.id !== undefined ? { approvalId: opts.id } : {}),
      ...(opts.yes ? { yes: true } : {}),
      ...(opts.save ? { save: opts.save as "session" | "repository" } : {}),
    });
    client.disconnect();
  });

program
  .command("destroy <session>")
  .description("Destroy a session")
  .action(async (session: string) => {
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    await client.destroySession(session);
    client.disconnect();
  });

// ── Worktree setup recipe trust (src/daemon/workspace-setup.ts) ────────────

const worktreeCmd = program
  .command("worktree")
  .description("Worktrees codeoid creates (forks, compare, routines): trust a repository's setup recipe, .codeoid/setup.yaml");

/** Ask y/N on the terminal; off a terminal, only --yes says yes. EOF is "no". */
async function confirmOnTerminal(
  question: string,
  yes: boolean | undefined,
  noTerminal = "Not trusted: pass --yes to trust without a terminal to confirm in.",
): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    console.error(noTerminal);
    return false;
  }
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((done) => {
    rl.once("close", () => done(""));
    rl.question(question, done);
  });
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

worktreeCmd
  .command("trust [dir]")
  .description(
    "Review the setup command in the repository's committed .codeoid/setup.yaml and let it run in new worktrees — pinned to that exact recipe: a changed recipe runs nothing until trusted again",
  )
  .option("--off", "stop trusting this repository's setup command")
  .option("--yes", "trust without asking to confirm (needed without a terminal)")
  .action(async (dir: string | undefined, o: { off?: boolean; yes?: boolean }) => {
    const target = resolve(dir ?? process.cwd());
    const config = loadConfig();
    const client = new TerminalClient(config);
    await client.connect();
    const fail = (resp: DaemonMessage): void => {
      console.error(`Error: ${resp.type === "response.error" ? resp.error : `unexpected reply ${resp.type}`}`);
      process.exitCode = 1;
    };
    try {
      const ask = await client.request({ type: "worktree.trust", id: randomUUID(), dir: target, ...(o.off ? { off: true } : { dryRun: true }) });
      if (ask.type !== "worktree.trust.result") return fail(ask);
      if (o.off) {
        console.log(ask.changed ? `No longer trusting the setup command of ${ask.path}.` : `${ask.path} had no trusted setup command.`);
        return;
      }
      if (!ask.recipeHash) {
        console.error(`There is no .codeoid/setup.yaml at the committed HEAD of ${ask.path}.`);
        process.exitCode = 1;
        return;
      }
      if (!ask.command) {
        console.log(`The recipe in ${ask.path} has no setup command — nothing to trust (its copy/share steps need no trust).`);
        return;
      }
      console.log(
        [
          `Repository: ${ask.path}`,
          `Recipe:     .codeoid/setup.yaml at HEAD (blob ${ask.recipeHash.slice(0, 12)})`,
          "Command:",
          ...ask.command.split("\n").map((l) => `  ${l}`),
          "",
          "It runs, as you, in every new worktree codeoid creates for this repository — together with",
          "any script it invokes from the committed tree (package.json lifecycle scripts, a Makefile, …).",
          "Prefer a command that runs no repository scripts, e.g. `bun install --ignore-scripts`.",
        ].join("\n"),
      );
      if (ask.trusted) {
        console.log("\nAlready trusted.");
        return;
      }
      if (!(await confirmOnTerminal("\nTrust this setup command? [y/N] ", o.yes))) {
        if (process.stdin.isTTY) console.error("Not trusted.");
        process.exitCode = 1;
        return;
      }
      const res = await client.request({ type: "worktree.trust", id: randomUUID(), dir: target, recipeHash: ask.recipeHash });
      if (res.type !== "worktree.trust.result") return fail(res);
      console.log(`Trusted: new worktrees of ${res.path} run this setup command while the recipe stays as it is.`);
      if (res.runCommands !== "trusted-repos") {
        console.log("Note: worktree.setup.runCommands is \"never\" — set it to \"trusted-repos\" (Settings, or config.json) for the command to run.");
      }
    } finally {
      client.disconnect();
    }
  });

// ── Workstreams (docs/workstreams-design.md) ────────────────────────────────

const workstreamCmd = program
  .command("workstream")
  .description("Named lines of work: which folders belong to which, and what their sessions get (docs/workstreams-design.md)");

/** Daemon-supplied text, made safe for the terminal. */
const clean = (s: string): string => sanitizeTerminalOutput(s);

/** Run one request against the daemon and hand the reply to `show`; exits non-zero on an error reply. */
async function workstreamRequest<T extends DaemonMessage["type"]>(
  msg: ClientMessage,
  want: T,
  show: (reply: Extract<DaemonMessage, { type: T }>) => void,
): Promise<void> {
  const client = new TerminalClient(loadConfig());
  await client.connect();
  try {
    const reply = await client.request(msg);
    if (reply.type !== want) {
      console.error(`Error: ${clean(reply.type === "response.error" ? reply.error : `unexpected reply ${reply.type}`)}`);
      process.exitCode = 1;
      return;
    }
    show(reply as Extract<DaemonMessage, { type: T }>);
  } finally {
    client.disconnect();
  }
}

// ── Saved approval rules (docs/secrets-and-memory-design.md §4.1) ─────────

const approvalsCmd = program
  .command("approvals")
  .description("Your saved approval rules: what runs without asking in guarded mode, and what's always refused (docs/approvals.md)");

approvalsCmd
  .command("ls")
  .description("List your rules: where each applies, when it last ran a call")
  .option("--json", "print the daemon's reply as JSON")
  .action(async (o: { json?: boolean }) => {
    await workstreamRequest({ type: "approval_rules.list", id: randomUUID() }, "approval_rules.list.result", (r) => {
      if (o.json) return void console.log(JSON.stringify(r, null, 2));
      if (r.rules.length === 0) return void console.log("No rules. Save one with `codeoid approve <session> --save session|repository`, or add one.");
      for (const rule of r.rules) {
        const where = rule.scope.kind === "everywhere" ? "everywhere" : `${rule.scope.kind} ${rule.scope.label}`;
        const used = rule.useCount > 0 ? `used ${rule.useCount}×, last ${new Date(rule.lastUsedAt ?? rule.createdAt).toLocaleString()}` : "not used yet";
        const ends = rule.expiresAt ? `, ends ${new Date(rule.expiresAt).toLocaleString()}` : "";
        console.log(`${clean(rule.id)}  ${rule.effect.padEnd(5)}  ${clean(rule.rule)}  — ${clean(where)} (${used}${ends})`);
      }
    });
  });

approvalsCmd
  .command("add <rule>")
  .description("Add a rule: Bash(npm test:*), Bash(make lint), mcp__<server>__<tool>, WebFetch(domain:<host>)")
  .option("--deny", "refuse what it matches, in every mode, instead of allowing it")
  .option("--session <session>", "for this session only")
  .option("--repository <dir>", "in this repository (a folder in it)")
  .option("--workstream <id>", "in every session of this workstream")
  .option("--everywhere", "in all your sessions")
  .action(async (rule: string, o: { deny?: boolean; session?: string; repository?: string; workstream?: string; everywhere?: boolean }) => {
    const picked = [o.session !== undefined, o.repository !== undefined, o.workstream !== undefined, o.everywhere === true].filter(Boolean).length;
    if (picked !== 1) {
      console.error("Say where it applies: one of --session, --repository, --workstream or --everywhere");
      process.exit(1);
    }
    const scope = o.session !== undefined ? "session" : o.repository !== undefined ? "repository" : o.workstream !== undefined ? "workstream" : "everywhere";
    let sessionId: string | undefined;
    if (o.session !== undefined) {
      const client = new TerminalClient(loadConfig());
      await client.connect();
      try {
        sessionId = (await client.resolveSessionId(o.session)) ?? undefined;
      } finally {
        client.disconnect();
      }
      if (!sessionId) {
        console.error(`No session ${clean(o.session)}`);
        process.exit(1);
      }
    }
    await workstreamRequest(
      {
        type: "approval_rules.add",
        id: randomUUID(),
        rule,
        effect: o.deny ? "deny" : "allow",
        scope,
        ...(sessionId ? { sessionId } : {}),
        ...(o.repository !== undefined ? { workdir: resolve(o.repository) } : {}),
        ...(o.workstream !== undefined ? { workstream: o.workstream } : {}),
      },
      "approval_rules.add.result",
      (r) => console.log(`Saved ${clean(r.rule.rule)} (${r.rule.effect}, ${r.rule.scope.kind === "everywhere" ? "everywhere" : `${r.rule.scope.kind} ${clean(r.rule.scope.label)}`}) as ${clean(r.rule.id)}.`),
    );
  });

approvalsCmd
  .command("rm <id>")
  .description("Remove one of your rules, by the id `codeoid approvals ls` shows")
  .action(async (id: string) => {
    await workstreamRequest({ type: "approval_rules.remove", id: randomUUID(), ruleId: id }, "response.ok", () => console.log(`Removed ${clean(id)}.`));
  });

// ── Secrets (docs/secrets-and-memory-design.md §2) ──────────────────────

const secretCmd = program
  .command("secret")
  .description("Secrets in what codeoid stores: the ones workstreams keep, and scrubbing older data (docs/secrets-and-memory-design.md)");

/** `<workstream>:<fingerprint>`, or a bare fingerprint (a session with no workstream), or `‹secret:kind:fp›` as copied. */
function keptRef(ref: string, workstream?: string): { workstream: string; fingerprint: string } | null {
  const copied = /^‹secret:[a-z0-9-]+:([0-9a-f]{8})›$/.exec(ref.trim());
  if (copied) return { workstream: workstream ?? "", fingerprint: copied[1]! };
  const m = /^(?:([a-z0-9][a-z0-9-]{0,63}):)?([0-9a-f]{8})$/.exec(ref.trim());
  return m ? { workstream: workstream ?? m[1] ?? "", fingerprint: m[2]! } : null;
}

secretCmd
  .command("ls")
  .description("List the detected secrets workstreams keep (captureSecrets: vault) — never their values")
  .option("--workstream <id>", "only this workstream's")
  .option("--json", "print the daemon's reply as JSON")
  .action(async (o: { workstream?: string; json?: boolean }) => {
    await workstreamRequest({ type: "secret.list", id: randomUUID(), ...(o.workstream ? { workstream: o.workstream } : {}) }, "secret.list.result", (r) => {
      if (o.json) return void console.log(JSON.stringify(r, null, 2));
      if (!r.enabled) console.log("Secret handling is off in this daemon (secrets.enabled).");
      if (r.secrets.length === 0) {
        console.log("No kept secrets. A workstream keeps detected secrets only with captureSecrets: \"vault\"; the default drops them.");
        return;
      }
      for (const k of r.secrets) {
        const ref = `${k.workstream ? `${clean(k.workstream)}:` : ""}${k.fingerprint}`;
        console.log(`${ref.padEnd(32)} ${clean(k.kind).padEnd(20)} last seen ${new Date(k.lastSeen).toISOString()}${k.sessionId ? `  session ${clean(k.sessionId.slice(0, 8))}` : ""}`);
      }
    });
  });

secretCmd
  .command("reveal <ref>")
  .description("Print a kept secret's value (<workstream>:<fingerprint>, or as copied: ‹secret:kind:fingerprint›). Your own token only; audited")
  .option("--workstream <id>", "the workstream that keeps it")
  .action(async (ref: string, o: { workstream?: string }) => {
    const k = keptRef(ref, o.workstream);
    if (!k) {
      console.error("Error: give <workstream>:<fingerprint>, a fingerprint, or the reference as copied");
      process.exitCode = 1;
      return;
    }
    await workstreamRequest({ type: "secret.reveal", id: randomUUID(), ...k }, "secret.reveal.result", (r) => {
      // The value itself, unaltered: it is what was asked for.
      console.log(r.value);
    });
  });

secretCmd
  .command("forget <ref>")
  .description("Forget a kept secret")
  .option("--workstream <id>", "the workstream that keeps it")
  .action(async (ref: string, o: { workstream?: string }) => {
    const k = keptRef(ref, o.workstream);
    if (!k) {
      console.error("Error: give <workstream>:<fingerprint>, a fingerprint, or the reference as copied");
      process.exitCode = 1;
      return;
    }
    await workstreamRequest({ type: "secret.forget", id: randomUUID(), ...k }, "response.ok", () => console.log(`Forgot ${k.workstream ? `${k.workstream}:` : ""}${k.fingerprint}.`));
  });

secretCmd
  .command("promote <ref>")
  .description("Make a kept secret a declared credential (an env credential), so it is matched by name from now on")
  .requiredOption("--as <id>", "the credential's id (lowercase letters, digits, dashes)")
  .option("--workstream <id>", "the workstream that keeps it")
  .action(async (ref: string, o: { as: string; workstream?: string }) => {
    const k = keptRef(ref, o.workstream);
    if (!k) {
      console.error("Error: give <workstream>:<fingerprint>, a fingerprint, or the reference as copied");
      process.exitCode = 1;
      return;
    }
    const client = new TerminalClient(loadConfig());
    await client.connect();
    try {
      const fail = (reply: DaemonMessage): boolean => {
        if (reply.type !== "response.error") return false;
        console.error(`Error: ${clean(reply.error)}`);
        process.exitCode = 1;
        return true;
      };
      const revealed = await client.request({ type: "secret.reveal", id: randomUUID(), ...k });
      if (fail(revealed) || revealed.type !== "secret.reveal.result") return;
      if (fail(await client.request({ type: "credential.upsert", id: randomUUID(), item: { id: o.as, kind: "env", description: `promoted from ${revealed.kind} ${k.fingerprint}` } }))) return;
      if (fail(await client.request({ type: "credential.set_value", id: randomUUID(), credential: o.as, value: revealed.value }))) return;
      if (fail(await client.request({ type: "secret.forget", id: randomUUID(), ...k }))) return;
      console.log(`Credential "${o.as}" now holds it; from now on it shows as ‹credential:${o.as}›. Give it to a workstream's env to use it.`);
    } finally {
      client.disconnect();
    }
  });

secretCmd
  .command("scrub")
  .description("Rewrite what was stored before secret handling (transcripts, memory, dispatch tasks) with secrets replaced by references. Stop the daemon first")
  .option("--dry-run", "say what would change, change nothing")
  .action(async (o: { dryRun?: boolean }) => {
    const config = loadConfig();
    const { acquireDaemonLocks: acquire, daemonOwnedDirs: owned, DataDirLockError: LockError } = await import("./daemon/data-lock.js");
    let locks: { release(): void };
    try {
      locks = acquire(owned(config), { log: () => {} });
    } catch (err) {
      if (err instanceof LockError) {
        console.error(`Error: the daemon is running (${clean(err.message)}). Stop it first: scrubbing rewrites what it writes to.`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    try {
      const { Store: DaemonStore } = await import("./daemon/store.js");
      const { SecretService, addDaemonKnownSources } = await import("./daemon/secrets/service.js");
      const { createSecretStore } = await import("./daemon/credentials/store.js");
      const { AccountStore } = await import("./daemon/accounts.js");
      const { EndpointStore } = await import("./daemon/openai-endpoints.js");
      const { scrubTranscripts, scrubMemoryDb, scrubDispatchTasks } = await import("./daemon/secrets/scrub-stored.js");
      const store = new DaemonStore(config.dbPath);
      try {
        // No vault: a scrub of old data keeps nothing, whatever the workstreams say.
        let unchecked = 0;
        const secrets = new SecretService({
          ...(config.secrets ? { config: { ...config.secrets, captureSecrets: "drop" } } : {}),
          configDir: getConfigDir(),
          offline: true,
          onUnchecked: () => void unchecked++,
        });
        addDaemonKnownSources(secrets, {
          credentials: () => config.credentials ?? [],
          secretStore: createSecretStore(config.credentialStore),
          accounts: new AccountStore(),
          endpoints: new EndpointStore(),
          store,
        });
        const scrub = <T,>(v: T) => secrets.scrubValue(v);
        const t = scrubTranscripts(config.transcriptDir, scrub, !!o.dryRun);
        const episodes = config.memory?.dbPath ? scrubMemoryDb(config.memory.dbPath, scrub, !!o.dryRun) : 0;
        store.close();
        const tasks = scrubDispatchTasks(config.dbPath, scrub, !!o.dryRun);
        const verb = o.dryRun ? "would change" : "changed";
        console.log(`Transcripts: ${t.filesChanged} of ${t.files} files ${verb} (${t.linesChanged} lines).`);
        console.log(`Memory: ${episodes} episode bodies ${verb}.`);
        console.log(`Dispatch tasks: ${tasks} ${verb}.`);
        if (unchecked > 0) console.log(`${unchecked} text(s) were too large to check and were left as they are.`);
        if (!o.dryRun && t.filesChanged + episodes + tasks > 0) console.log("Done. A backend's own copy (Claude Code's ~/.claude/projects, Codex's sessions) is its own, and isn't changed.");
      } finally {
        try {
          store.close();
        } catch {}
      }
    } finally {
      locks.release();
    }
  });

workstreamCmd
  .command("ls")
  .description("List the configured workstreams")
  .option("--json", "print the daemon's reply as JSON")
  .action(async (o: { json?: boolean }) => {
    await workstreamRequest({ type: "workstream.list", id: randomUUID() }, "workstream.list.result", (r) => {
      if (o.json) return void console.log(JSON.stringify(r, null, 2));
      if (r.workstreams.length === 0) {
        console.log("No workstreams configured. Add a `workstreams` block to config.json (docs/workstreams-design.md §4).");
        return;
      }
      for (const w of r.workstreams) {
        const tags = [w.abstract ? "base" : w.claim, `share:${w.share}`, ...(r.default === w.id ? ["default"] : [])];
        const rules = w.match.paths.length + w.match.remotes.length;
        console.log(
          `${clean(w.id).padEnd(20)} ${clean(w.name).padEnd(24)} ${tags.join(", ").padEnd(32)} ${rules} rule${rules === 1 ? "" : "s"}, ${w.servers.length} server${w.servers.length === 1 ? "" : "s"}`,
        );
      }
      console.log(`\nServer isolation: ${r.isolateGlobalServers ? "on" : "off — every session still gets every server"} · revision ${r.revision}`);
    });
  });

workstreamCmd
  .command("show <id>")
  .description("Show one workstream, its bases merged in")
  .option("--json", "print it as JSON")
  .action(async (id: string, o: { json?: boolean }) => {
    await workstreamRequest({ type: "workstream.list", id: randomUUID() }, "workstream.list.result", (r) => {
      const w = r.workstreams.find((x) => x.id === id);
      if (!w) {
        console.error(`No workstream "${id}" — see \`codeoid workstream ls\`.`);
        process.exitCode = 1;
        return;
      }
      if (o.json) return void console.log(JSON.stringify(w, null, 2));
      const line = (k: string, v: string): void => console.log(`${k.padEnd(14)} ${clean(v)}`);
      line("id", w.id);
      line("name", w.name);
      if (w.abstract) line("kind", "base (no folders or sessions of its own)");
      if (w.extends.length > 0) line("extends", w.extends.join(", "));
      line("claim", w.claim === "exclusive" ? `exclusive${w.allowOverride ? "" : " (no override)"}` : "suggest");
      line("share", w.share);
      for (const p of w.match.paths) line("path", p);
      for (const rr of w.match.remotes) line("remote", rr);
      for (const s of w.servers) line("server", `${s.server}${s.credential ? ` (credential ${s.credential})` : ""}${s.from !== w.id ? ` — from ${s.from}` : ""}`);
      for (const [backend, account] of Object.entries(w.accounts)) line("account", `${backend}: ${account}`);
      for (const [k, v] of Object.entries(w.defaults)) if (v) line("default", `${k}: ${v}`);
      for (const e of w.env) line("env", e);
      if (w.git?.name || w.git?.email) line("git", [w.git.name, w.git.email && `<${w.git.email}>`].filter(Boolean).join(" "));
      for (const d of w.skillDirs) line("skills", d);
    });
  });

workstreamCmd
  .command("move <session> <workstream>")
  .description("Move a session to another home workstream: its whole conversation goes with it, so the share policy of its old home (and of each workstream it read) decides; applied at its next turn")
  .action(async (session: string, workstream: string) => {
    const client = new TerminalClient(loadConfig());
    await client.connect();
    try {
      await client.sessionWorkstream(session, { kind: "set_workstream", workstream });
    } finally {
      client.disconnect();
    }
  });

workstreamCmd
  .command("ref <action> <session> <workstream[:dir]>")
  .description("add | rm: let a session read another workstream (its folders read-only, or only <dir>, and its memory), or stop")
  .action(async (action: string, session: string, target: string) => {
    if (action !== "add" && action !== "rm") {
      console.error("codeoid workstream ref add|rm <session> <workstream>[:<dir>]");
      process.exit(1);
    }
    let ref: { workstream: string; paths?: string[] };
    try {
      [ref] = referenceFlags([target]) as [{ workstream: string; paths?: string[] }];
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
    const client = new TerminalClient(loadConfig());
    await client.connect();
    try {
      await client.sessionWorkstream(session, action === "add" ? { kind: "add_reference", ...ref } : { kind: "remove_reference", workstream: ref.workstream });
    } finally {
      client.disconnect();
    }
  });

workstreamCmd
  .command("match [dir]")
  .description("Which workstream a folder belongs to, and why — what a new session there would get")
  .option("--workstream <id>", "check an explicit choice against the folder")
  .option("--json", "print the resolution as JSON")
  .action(async (dir: string | undefined, o: { workstream?: string; json?: boolean }) => {
    const target = dir ? dirFlag(dir) : process.cwd();
    await workstreamRequest(
      { type: "workstream.resolve", id: randomUUID(), workdir: target, ...(o.workstream ? { workstream: o.workstream } : {}) },
      "workstream.resolve.result",
      (r) => {
        if (o.json) return void console.log(JSON.stringify(r, null, 2));
        const res = r.resolution;
        console.log(`Folder:     ${clean(r.workdir)}`);
        if (res.home) {
          const how = res.source === "matched" ? `matched by ${res.matchedBy}` : res.source === "default" ? "the default (no rule matched)" : res.source;
          console.log(`Workstream: ${clean(res.home)} — ${clean(how)}`);
        } else if (res.ambiguous) {
          console.log(`Workstream: none — ${clean(res.ambiguous.join(" and "))} both match. Choose one with --workstream, or make one rule more specific.`);
        } else {
          console.log("Workstream: none — no rule matches and no default is set.");
        }
        if (res.conflict) {
          const c = res.conflict;
          console.log(
            `\n⚠ This folder belongs to "${clean(c.folder)}" (exclusive). A session here in "${clean(c.chosen)}" would ${
              c.overridable ? "need a confirmed override" : "be refused: that workstream allows no override"
            }.`,
          );
        }
        if (res.candidates.length > 0) {
          console.log("\nMatching rules, best first:");
          for (const m of res.candidates) {
            console.log(`  ${clean(m.workstream).padEnd(20)} ${m.kind === "remote" ? `remote ${clean(m.rule)}${m.via === "upstream" ? " (upstream)" : ""}` : clean(m.rule)}  [${m.claim}]`);
          }
        }
      },
    );
  });

workstreamCmd
  .command("import")
  .description(
    "Propose workstreams from what is on disk — your repositories grouped by their remote's owner, and the MCP servers in Claude's global config — as a config block to review. Writes nothing.",
  )
  .option("--root <dir>", "a folder whose subfolders are your repositories (repeatable; default ~/Workspace, else this folder)", (v: string, p: string[] = []) => [...p, v], [] as string[])
  .option("--json", "print the proposal as JSON")
  .action(async (o: { root: string[]; json?: boolean }) => {
    const { existsSync } = await import("node:fs");
    const { homedir } = await import("node:os");
    const { proposeWorkstreams } = await import("./daemon/workstreams/import.js");
    const { readGlobalServers } = await import("./daemon/mcp/workdir-servers.js");
    const defaultRoot = join(homedir(), "Workspace");
    const roots = o.root.length > 0 ? o.root.map(dirFlag) : [existsSync(defaultRoot) ? defaultRoot : process.cwd()];
    const global = Object.keys((await readGlobalServers()) ?? {});
    const p = proposeWorkstreams(roots, global);
    if (o.json) return void console.log(JSON.stringify(p, null, 2));
    if (p.items.length === 0) {
      console.log(`No repositories with a remote under ${roots.join(", ")}.`);
      return;
    }
    console.log("Proposed workstreams (one per remote owner). Review, rename, merge, then add to config.json:\n");
    const block = {
      workstreams: {
        isolateGlobalServers: false,
        items: p.items.map(({ id, name, match }) => ({ id, name, claim: "suggest", match, mcpServers: [] as string[] })),
      },
    };
    console.log(JSON.stringify(block, null, 2));
    console.log("\nFolders each would match:");
    for (const it of p.items) console.log(`  ${clean(it.id)}: ${it.folders.length} — ${clean(it.folders.slice(0, 4).join(", "))}${it.folders.length > 4 ? ", …" : ""}`);
    if (p.unmatched.length > 0) console.log(`\nNo remote (add a path rule, or leave them to a default): ${clean(p.unmatched.join(", "))}`);
    if (p.globalServers.length > 0) {
      console.log(`\nClaude's global MCP servers, reaching every session today: ${clean(p.globalServers.join(", "))}`);
      console.log("Add each to the mcpServers of the workstreams that should reach it. Isolation stays off until you set isolateGlobalServers: true.");
    }
  });

// ── Outward control plane (/mcp/control — docs/mcp-control.md) ─────────────

const mcp = program
  .command("mcp")
  .description("Let external agents drive codeoid over MCP (docs/mcp-control.md), and manage a session's MCP servers");

// ── Connections through /mcp/control's OAuth sign-in (a claude.ai connector, Claude Duet) ──

const connections = mcp.command("connections").description("Connections that signed in to /mcp/control with OAuth (a claude.ai connector, Claude Duet): approve, list, revoke");

/** What a connection may do, in a few words. */
const mayDo = (g: { autonomous: boolean; git?: boolean; unsandboxed?: boolean }): string => ["operate", ...(g.autonomous ? ["autonomous"] : []), ...(g.git ? ["git"] : []), ...(g.unsandboxed ? ["unsandboxed"] : [])].join(" + ");
const GIT_PERMISSION = "sessions it makes may use the git remotes you connected (codeoid sandbox git connect): fetch, push branches of their own and, where you connected one for pull requests, open them as you. In autonomous mode without asking you";
const UNSANDBOXED_PERMISSION = "it may also prompt your autonomous sessions that have no enforced sandbox (or have Docker access, or your home as their workspace): whatever it asks there runs as you on this machine, with your files and logins";
/** The owner's yes to letting a connection past the sandbox, said in full. */
const confirmUnsandboxed = async (yes: boolean | undefined): Promise<boolean> => {
  console.log(`Without a sandbox: ${UNSANDBOXED_PERMISSION}.`);
  return confirmOnTerminal("Allow it? [y/N] ", yes, "Not changed: pass --yes to allow it without a terminal to confirm in.");
};

/** "2026-12-13 10:42" from epoch ms. */
const whenMs = (ms: number | null): string => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "never");

connections
  .command("ls")
  .description("Sign-ins waiting for approval, and your connections")
  .action(() =>
    withClient(async (c) => {
      const resp = await c.request({ type: "mcp.connections.list", id: randomUUID() });
      if (resp.type !== "mcp.connections.list.result") {
        process.exitCode = 1;
        return c.printError(resp);
      }
      if (!resp.enabled) console.log("OAuth sign-in for /mcp/control is off here (mcpControl.oauth.enabled, mcpControl.oauth.publicUrl).");
      if (resp.pending.length > 0) {
        console.log("Waiting for approval:");
        for (const p of resp.pending) console.log(`  ${sanitizeTerminalOutput(p.clientName)} (returns to ${sanitizeTerminalOutput(p.redirectHost)})  expires ${whenMs(p.expiresAt)}`);
        console.log("  approve: codeoid mcp connections approve <code shown on the sign-in page> [--autonomous] [--git] [--unsandboxed]");
      }
      if (resp.connections.length === 0 && resp.enabled) console.log("No connections.");
      for (const g of resp.connections) {
        console.log(`  ${g.id}  ${sanitizeTerminalOutput(g.clientName)}  ${mayDo(g)}  since ${whenMs(g.createdAt)}  last used ${whenMs(g.lastUsedAt)}`);
      }
    }),
  );

connections
  .command("approve <code>")
  .description("Approve the sign-in whose page shows <code> (only one you opened yourself): it acts as you (delegated) and can create, prompt and stop sessions")
  .option("--autonomous", "also let it start autonomous sessions, and prompt yours, only where the OS sandbox is on and enforced, without Docker access, and not in your home directory")
  .option("--git", GIT_PERMISSION)
  .option("--unsandboxed", `${UNSANDBOXED_PERMISSION}. Needs --autonomous; asks you to confirm`)
  .option("--yes", "with --unsandboxed: don't ask to confirm (needed without a terminal)")
  .action((code: string, opts: { autonomous?: boolean; git?: boolean; unsandboxed?: boolean; yes?: boolean }) =>
    withClient(async (c) => {
      if (opts.unsandboxed && !(await confirmUnsandboxed(opts.yes))) {
        process.exitCode = 1;
        return;
      }
      const resp = await c.request({
        type: "mcp.connections.approve",
        id: randomUUID(),
        code: code.trim(),
        ...(opts.autonomous ? { autonomous: true } : {}),
        ...(opts.git ? { git: true } : {}),
        ...(opts.unsandboxed ? { unsandboxed: true } : {}),
      });
      if (resp.type !== "mcp.connections.approve.result") {
        process.exitCode = 1;
        return c.printError(resp);
      }
      console.log(`Approved ${sanitizeTerminalOutput(resp.connection.clientName)} (${resp.connection.id}): ${mayDo(resp.connection)}. The sign-in page finishes on its own.`);
      if ((opts.git && !resp.connection.git) || (opts.unsandboxed && !resp.connection.unsandboxed)) {
        console.error("The daemon didn't take every permission you gave: it's older than this command. Update and restart it, then `codeoid mcp connections permit`.");
        process.exitCode = 1;
      }
      console.log(`Revoke with: codeoid mcp connections revoke ${resp.connection.id}`);
    }),
  );

connections
  .command("permit <id>")
  .description("Change what one of your connections may do, from its next call (no new sign-in): each permission is off unless you turn it on")
  .option("--git", GIT_PERMISSION)
  .option("--no-git", "take git back: sessions it made stop reaching your remotes at once")
  .option("--unsandboxed", `${UNSANDBOXED_PERMISSION}. Only for a connection approved with autonomy; asks you to confirm`)
  .option("--no-unsandboxed", "take that back")
  .option("--yes", "with --unsandboxed: don't ask to confirm (needed without a terminal)")
  .action((id: string, opts: { git?: boolean; unsandboxed?: boolean; yes?: boolean }) =>
    withClient(async (c) => {
      if (opts.git === undefined && opts.unsandboxed === undefined) {
        console.error("Say what to change: --git, --no-git, --unsandboxed or --no-unsandboxed.");
        process.exitCode = 1;
        return;
      }
      if (opts.unsandboxed && !(await confirmUnsandboxed(opts.yes))) {
        process.exitCode = 1;
        return;
      }
      const resp = await c.request({ type: "mcp.connections.permit", id: randomUUID(), connectionId: id, ...(opts.git !== undefined ? { git: opts.git } : {}), ...(opts.unsandboxed !== undefined ? { unsandboxed: opts.unsandboxed } : {}) });
      if (resp.type !== "mcp.connections.approve.result") {
        process.exitCode = 1;
        return c.printError(resp);
      }
      console.log(`${sanitizeTerminalOutput(resp.connection.clientName)} (${resp.connection.id}): ${mayDo(resp.connection)}.`);
    }),
  );

connections
  .command("deny <code>")
  .description("Decline the sign-in showing <code>")
  .action((code: string) =>
    withClient(async (c) => {
      const resp = await c.request({ type: "mcp.connections.deny", id: randomUUID(), code: code.trim() });
      if (resp.type !== "response.ok") {
        process.exitCode = 1;
        return c.printError(resp);
      }
      console.log("Declined.");
    }),
  );

connections
  .command("revoke <id>")
  .description("Revoke a connection: its tokens stop working at once")
  .action((id: string) =>
    withClient(async (c) => {
      const resp = await c.request({ type: "mcp.connections.revoke", id: randomUUID(), connectionId: id });
      if (resp.type !== "response.ok") {
        process.exitCode = 1;
        return c.printError(resp);
      }
      console.log("Revoked.");
    }),
  );

mcp
  .command("headers")
  .description("Print a fresh Authorization header as JSON — an MCP client's headersHelper")
  .option("--scopes <spec>", `scope preset (${Object.keys(MCP_SCOPE_PRESETS).join(" | ")}) or a comma-separated list`, "observe")
  .action(async (opts: { scopes: string }) => {
    try {
      const config = loadConfig();
      const out = await mcpHeaders(config, opts.scopes);
      for (const w of out.warnings) console.error(w);
      if (cleartextOffHost(controlUrl(config.daemonUrl))) {
        console.error("codeoid: warning — the daemon URL is plain http to another host; this token would cross the network unencrypted.");
      }
      process.stdout.write(`${out.stdout}\n`);
    } catch (err) {
      if (!(err instanceof TokenError)) throw err;
      for (const line of err.lines) console.error(line);
      process.exit(1);
    }
  });

mcp
  .command("config")
  .description("Print an MCP client config entry (Claude Code .mcp.json shape) for this daemon")
  .option("--scopes <spec>", `scope preset (${Object.keys(MCP_SCOPE_PRESETS).join(" | ")}) or a comma-separated list`, "observe")
  .option("--name <name>", "server name in the client", "codeoid")
  .action((opts: { scopes: string; name: string }) => {
    try {
      const config = loadConfig();
      console.log(JSON.stringify(mcpConfig(config, opts), null, 2));
      if (cleartextOffHost(controlUrl(config.daemonUrl))) {
        console.error(
          "\nWarning: this URL is plain http to another host — the bearer token would cross the network unencrypted. Put the daemon behind TLS (wss://) first.",
        );
      }
    } catch (err) {
      if (err instanceof TokenError) {
        for (const line of err.lines) console.error(line);
      } else {
        console.error(err instanceof Error ? err.message : String(err));
      }
      process.exit(1);
    }
    console.error(
      "\nThe daemon must have the endpoint on: set mcpControl.enabled (and mcpControl.allowActions to let the client create/send) in ~/.codeoid/config.json, then restart.",
    );
  });

mcp
  .command("adopt <server>")
  .description("Have codeoid sign in to a remote MCP server from Claude's own config, instead of an interactive Claude Code session (#390)")
  .option("--session <session>", "also look in this session's workdir (a .mcp.json, project servers)")
  .option("--url <url>", "the server's URL: required for a project's own server (its address was chosen by the project — naming it is your consent), and when two servers share the name")
  .action((server: string, opts: { session?: string; url?: string }) => withClient((c) => c.mcpAdopt(server, opts.session, opts.url)));

mcp
  .command("signin <server>")
  .description("Sign in to an OAuth MCP server in codeoid's registry (one you adopted, or configured with oauth)")
  .option("--callback-url <url>", "finish a sign-in from the address the browser landed on")
  .option("--credential <id>", "sign in to one of the server's named OAuth credentials (a workstream's own sign-in) instead of its default")
  .action((server: string, opts: { callbackUrl?: string; credential?: string }) => withClient((c) => c.mcpSignin(server, opts.callbackUrl, opts.credential)));

mcp
  .command("reconnect <session> <server>")
  .description("Redial one of a session's MCP servers that's down — e.g. one that failed when the session started and has since been fixed")
  .action((session: string, server: string) => withClient((c) => c.mcpReconnect(session, server)));

mcp
  .command("refresh <session>")
  .description("Use MCP servers added or changed in Claude's config in a session (its backend restarts and resumes the conversation)")
  .action((session: string) => withClient((c) => c.mcpRefresh(session)));

mcp
  .command("approve <session> <server>")
  .description("Approve a project's MCP server (from its .mcp.json or project settings) for every backend in the session's workdir")
  .option("--path <file>", "the file it's declared in, when more than one declares it")
  .option("--yes <fingerprint>", "approve the entry you reviewed (its fingerprint, as the review printed it); without it, the entry is only shown")
  .action((session: string, server: string, opts: { path?: string; yes?: string }) => withClient((c) => c.mcpApprove(session, server, opts)));

// ── Packs (dynamic pack loading — docs/pack-loading.md) ─────────────────────

/** Connect, run one pack command, disconnect. */
async function withClient(fn: (c: TerminalClient) => Promise<void>): Promise<void> {
  const client = new TerminalClient(loadConfig());
  await client.connect();
  try {
    await fn(client);
  } finally {
    client.disconnect();
  }
}

// ── Routines (docs/routines.md) ─────────────────────────────────────────────

/** Options shared by `routine add` and `routine edit`. */
function routineSpecOptions(cmd: Command, mode: "add" | "edit"): Command {
  cmd
    .option("-w, --workdir <dir>", mode === "add" ? "directory the agent works in (default: here)" : "directory the agent works in")
    .option("-p, --prompt <text>", "what the agent should do — may use {{check}}, {{payload}}, {{last_summary}}, {{trigger}}, {{now}}, {{routine}}")
    .option("--prompt-file <path>", "read the prompt from a file")
    .option("--cron <expr>", 'run on a cron schedule, e.g. "0 9 * * 1-5"')
    .option("--tz <zone>", "IANA timezone for --cron (default: this machine's)")
    .option("--every <interval>", "run every interval, e.g. 15m, 2h, 1d")
    .option("--at <time>", "run once, at ISO 8601 with a zone (Z or +08:00)")
    .option("--check <command>", "pre-run gate: no output = nothing to do (no agent, no cost)")
    .option("--check-timeout <s>", "check timeout in seconds (default 60)")
    .option("--provider <id>", "backend: claude, codex, gemini, qwen, …")
    .option("--model <name>", "model for the backend")
    .option("--sandbox <provider>", "OS sandbox for its runs: auto | bwrap | seatbelt | docker | off (default: sandbox.provider); a run whose sandbox can't run here doesn't start")
    .option("--network <mode>", "what a sandboxed command may reach: on | off | allowlist")
    .option("--allow-host <host>", "a host the allowlist lets through (repeatable)", collect, [])
    .option("--docker-socket", "let its runs' commands reach the container runtime (Docker access can reach the whole machine; needs session:approve)")
    .option("--guarded", "every non-read tool waits for your approval")
    .option("--autonomous", "tools auto-approve within --tool-budget (default)")
    .option("--tool-budget <n>", "autonomous tool calls per run (default 50)")
    .option("--max-minutes <n>", "wall-clock limit per run (default 15)")
    .option("--max-cost <usd>", "spend ceiling per run")
    .option("--daily-cost <usd>", "spend ceiling per day (UTC)")
    .option("--persistent", "reuse one session across runs (keeps the conversation)")
    .option("--fresh", "a new session per run (default)")
    .option("--worktree", "run in a fresh git worktree each time")
    .option("--overlap <policy>", "if a run is still going: skip (default) or queue")
    .option("--catch-up", "after downtime, run once for a missed fire")
    .option("--jitter <s>", "spread the start by up to this many seconds")
    .option("--notify <policy>", "on_change (default), always, or never")
    .option("--keep <n>", "run sessions to keep (default 5)")
    .option("--api", "enable the routine's API trigger (prints its token once)")
    .option("--failure-pause <n>", "pause after N consecutive failures (default 3, 0 = never)")
    .option("--loop", "start a loop run instead of a session: the prompt is its objective, --verify its acceptance checks (docs/routines.md)")
    .option("--verify <check>", "loop: a check its run must make pass, as `cmd` or `id: cmd` (repeatable; --check is the gate before it)", collect, [])
    .option("--test", "loop: the --verify checks are test runs (running no tests does not pass)")
    .option("--attempts <n>", "loop: worker attempts, including the first (default 3)")
    .option("--attempt-minutes <n>", "loop: wall time per attempt (default 10)")
    .option("--run-minutes <n>", "loop: active time across the run (default 30)")
    .option("--budget <n>", "loop: autonomous tool calls per attempt (default 60)");
  if (mode === "edit") {
    cmd
      .option("--no-schedule", "remove the schedule (run on demand only)")
      .option("--no-check", "remove the check")
      .option("--no-worktree", "stop using a worktree")
      .option("--no-catch-up", "don't catch up missed fires")
      .option("--no-api", "turn the API trigger off (revokes its token)")
      .option("--no-loop", "run a session again instead of starting a loop");
  }
  return cmd;
}

/** Print an API token once, with how to call it. */
function printRoutineToken(token: string, routineId: string): void {
  const base = loadConfig().daemonUrl.replace(/^ws/, "http").replace(/\/+$/, "");
  console.log(`\n  API token (shown once — store it now):\n    ${token}`);
  console.log(`\n  Fire it:\n    curl -X POST ${base}${routineFirePath(routineId)} \\\n      -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" \\\n      -d '{"text": "optional payload: data for the run"}'\n`);
}

// ── Loops (docs/loop-engineering-design.md) ─────────────────────────────────

const loop = program
  .command("loop")
  .description("Pursue an objective in its own worktree until the daemon's own checks pass (docs/loops.md)");


loop
  .command("start <objective>")
  .description("Start a repair run: reproduce failing checks, repair in an isolated worktree, verify, commit to the run's branch")
  .requiredOption("--workdir <dir>", "The git repository to repair (it is never modified; the run works in its own worktree)")
  .option("--check <cmd>", "A check that must pass, as `cmd` or `id: cmd` (repeatable)", collect, [])
  .option("--test", "The checks are test runs: exiting 0 after running no tests does not pass")
  .option("--attempts <n>", "Worker attempts, including the first (default 3)")
  .option("--attempt-minutes <n>", "Wall time per attempt (default 10)")
  .option("--run-minutes <n>", "Active time across the run (default 30)")
  .option("--budget <n>", "Autonomous tool calls per attempt (default 60)")
  .option("--provider <id>", "Backend for the worker (default: the daemon's)")
  .option("--model <id>", "Model for the worker")
  .option("--sandbox <provider>", "The worker's OS sandbox: auto | bwrap | seatbelt | docker | off (default: sandbox.provider); the run is refused where it can't run")
  .option("--network <mode>", "What the worker's commands may reach: on | off | allowlist")
  .option("--allow-host <host>", "A host the allowlist lets through (repeatable)", collect, [])
  .option("--docker-socket", "Let the worker's commands and the checks reach the container runtime (tests that start containers). Docker access can reach the whole machine")
  .option("--wait", "Follow the run until it ends")
  .action(
    (
      objective: string,
      f: {
        workdir: string;
        check: string[];
        test?: boolean;
        attempts?: string;
        attemptMinutes?: string;
        runMinutes?: string;
        budget?: string;
        provider?: string;
        model?: string;
        sandbox?: string;
        network?: string;
        allowHost: string[];
        dockerSocket?: boolean;
        wait?: boolean;
      },
    ) =>
      withClient(async (c) => {
        let sandbox: SessionSandboxSetting | undefined;
        try {
          sandbox = sandboxSettingFromFlags(f);
        } catch (e) {
          console.error(e instanceof Error ? e.message : String(e));
          process.exitCode = 1;
          return;
        }
        if (f.check.length === 0) {
          console.error("Give at least one --check: the command that must pass.");
          process.exitCode = 1;
          return;
        }
        const int = (v: string | undefined) => (v === undefined ? undefined : Number.parseInt(v, 10));
        const limits = {
          ...(f.attempts ? { attempts: int(f.attempts) } : {}),
          ...(f.attemptMinutes ? { attemptMinutes: int(f.attemptMinutes) } : {}),
          ...(f.runMinutes ? { runMinutes: int(f.runMinutes) } : {}),
        };
        const res = await c.request({
          type: "loop.start",
          id: randomUUID(),
          objective,
          workdir: resolve(f.workdir),
          checks: f.check.map((raw) => ({ ...parseCheckFlag(raw), ...(f.test ? { expectTests: true } : {}) })),
          ...(f.provider ? { provider: f.provider } : {}),
          ...(f.model ? { model: f.model } : {}),
          ...(sandbox ? { sandbox } : {}),
          ...(f.budget ? { toolBudget: int(f.budget) } : {}),
          ...(Object.keys(limits).length > 0 ? { limits: limits as never } : {}),
        });
        if (res.type !== "loop.snapshot") return c.printError(res);
        console.log(formatLoop(res.run, res.attempts).join("\n"));
        if (f.wait) await followLoop(c, res.run.id);
      }),
  );

loop
  .command("ls")
  .description("Your loop runs, newest first")
  .action(() =>
    withClient(async (c) => {
      const res = await c.request({ type: "loop.list", id: randomUUID() });
      if (res.type !== "loop.list.result") return c.printError(res);
      if (res.runs.length === 0) console.log("No loop runs.");
      for (const r of res.runs) console.log(formatLoopRow(r));
    }),
  );

loop
  .command("show <runId>")
  .description("A run's contract, attempts, evidence, and (with --events) its history")
  .option("--events", "Include the run's event history")
  .option("--wait", "Follow the run until it ends")
  .action((runId: string, f: { events?: boolean; wait?: boolean }) =>
    withClient(async (c) => {
      const id = await resolveLoopId(c, runId);
      if (!id) return;
      const res = await c.request({ type: "loop.get", id: randomUUID(), runId: id, events: f.events === true });
      if (res.type !== "loop.snapshot") return c.printError(res);
      console.log(formatLoop(res.run, res.attempts, res.events).join("\n"));
      if (f.wait) await followLoop(c, id);
    }),
  );

for (const verb of ["cancel", "pause", "resume"] as const) {
  loop
    .command(`${verb} <runId>`)
    .description(
      verb === "cancel"
        ? "Stop the run now"
        : verb === "pause"
          ? "Stop at the next attempt boundary (a running attempt finishes)"
          : "Continue a paused run",
    )
    .action((runId: string) =>
      withClient(async (c) => {
        const id = await resolveLoopId(c, runId);
        if (!id) return;
        const res = await c.request({ type: `loop.${verb}`, id: randomUUID(), runId: id });
        if (res.type !== "loop.snapshot") return c.printError(res);
        console.log(formatLoopRow(res.run));
      }),
    );
}

loop
  .command("steer <runId> <text>")
  .description("Guidance for the next attempt, or the answer to the worker's question")
  .action((runId: string, text: string) =>
    withClient(async (c) => {
      const id = await resolveLoopId(c, runId);
      if (!id) return;
      const res = await c.request({ type: "loop.steer", id: randomUUID(), runId: id, text });
      if (res.type !== "loop.snapshot") return c.printError(res);
      console.log(formatLoopRow(res.run));
    }),
  );

// ── Loop watches: repository events start repair runs (docs/loops.md) ───────

const watch = loop
  .command("watch")
  .description("Start repair runs from failing CI checks and review comments on your branches (docs/loops.md#watches)");

watch
  .command("add")
  .description("Watch a repository's branches (or your open PRs) for failing CI checks, and optionally review comments")
  .requiredOption("--workdir <dir>", "The repository; its origin remote must be on github.com")
  .option("--branch <b>", "A branch to watch (repeatable)", collect, [])
  .option("--my-prs", "Watch the heads of your open pull requests instead")
  .option(
    "--ci <map>",
    "`<check name>: <command>` — a CI check (exact or glob) and the local command that reproduces it; `<name>@<app>: …` for a check another GitHub App reports (default github-actions) (repeatable)",
    collect,
    [],
  )
  .option("--test", "The mapped commands are test runs: running no tests does not pass")
  .option("--review", "Also start a run for a PR comment that mentions codeoid")
  .option("--allow <login>", "GitHub login whose comments count (repeatable; default: you, as gh is signed in)", collect, [])
  .option("--mention <token>", "The token a comment must contain (default @codeoid)")
  .option("--trust <login>", "Another GitHub login whose commits may be on a head the watch runs; list everyone who merges to a watched branch. A bot as name[bot] trusts anyone who can make that bot push (repeatable; you are always trusted)", collect, [])
  .addOption(trustHeadOption(TRUST_HEAD_HELP("With --branch: ")))
  .option("--per-hour <n>", "Runs the watch may start per hour (default 6)")
  .option("--attempts <n>", "Worker attempts per run (default 3)")
  .option("--budget <n>", "Autonomous tool calls per attempt (default 60)")
  .option("--provider <id>", "Backend for the runs' workers")
  .option("--model <id>", "Model for the runs' workers")
  .action(
    (f: {
      workdir: string;
      branch: string[];
      myPrs?: boolean;
      ci: string[];
      test?: boolean;
      review?: boolean;
      allow: string[];
      mention?: string;
      trust: string[];
      trustHead?: string[];
      perHour?: string;
      attempts?: string;
      budget?: string;
      provider?: string;
      model?: string;
    }) =>
      withClient(async (c) => {
        const fail = (m: string): void => {
          console.error(m);
          process.exitCode = 1;
        };
        if ((f.branch.length > 0) === (f.myPrs === true)) return fail("Give --branch (one or more) or --my-prs, not both.");
        if (f.trustHead && f.myPrs) return fail("--trust-head vouches for watched branches' heads; give it with --branch.");
        const trustHead = parseTrustHeadFlag(f.trustHead);
        if (typeof trustHead === "string") return fail(trustHead);
        if (f.ci.length === 0) return fail('Give at least one --ci "<check name>: <command>".');
        const ci = [];
        for (const raw of f.ci) {
          const m = parseCiFlag(raw);
          if (!m) return fail(`--ci ${JSON.stringify(raw)}: expected "<check name>: <command>".`);
          ci.push({ ...m, ...(f.test ? { expectTests: true } : {}) });
        }
        const int = (v: string) => Number.parseInt(v, 10);
        const res = await c.request({
          type: "loop.watch.create",
          id: randomUUID(),
          spec: {
            workdir: resolve(f.workdir),
            ...(f.myPrs ? { myPrs: true } : { branches: f.branch }),
            ci,
            ...(f.review || f.allow.length > 0 || f.mention
              ? { review: { enabled: true, ...(f.allow.length > 0 ? { allow: f.allow } : {}), ...(f.mention ? { mention: f.mention } : {}) } }
              : {}),
            ...(f.trust.length > 0 ? { trust: f.trust } : {}),
            ...(f.perHour ? { maxRunsPerHour: int(f.perHour) } : {}),
            ...(f.attempts ? { limits: { attempts: int(f.attempts) } } : {}),
            ...(f.budget ? { toolBudget: int(f.budget) } : {}),
            ...(f.provider ? { provider: f.provider } : {}),
            ...(f.model ? { model: f.model } : {}),
          },
          ...(trustHead ? { trustHead } : {}),
        });
        if (res.type !== "loop.watch.snapshot") return c.printError(res);
        console.log(formatWatch(res.watch, res.triggers).join("\n"));
      }),
  );

watch
  .command("ls")
  .description("Your loop watches")
  .action(() =>
    withClient(async (c) => {
      const res = await c.request({ type: "loop.watch.list", id: randomUUID() });
      if (res.type !== "loop.watch.list.result") return c.printError(res);
      if (res.watches.length === 0) console.log("No loop watches.");
      for (const w of res.watches) console.log(formatWatchRow(w));
    }),
  );

watch
  .command("show <watchId>")
  .description("A watch's rules, its last poll, and the events it acted on")
  .action((ref: string) =>
    withClient(async (c) => {
      const id = await resolveWatchId(c, ref);
      if (!id) return;
      const res = await c.request({ type: "loop.watch.get", id: randomUUID(), watchId: id });
      if (res.type !== "loop.watch.snapshot") return c.printError(res);
      console.log(formatWatch(res.watch, res.triggers).join("\n"));
    }),
  );

watch
  .command("pause <watchId>")
  .description("Stop polling (runs it started carry on)")
  .action((ref: string) =>
    withClient(async (c) => {
      const id = await resolveWatchId(c, ref);
      if (!id) return;
      const res = await c.request({ type: "loop.watch.update", id: randomUUID(), watchId: id, enabled: false });
      if (res.type !== "loop.watch.snapshot") return c.printError(res);
      console.log(formatWatchRow(res.watch));
    }),
  );

watch
  .command("resume <watchId>")
  .description("Start polling again")
  .addOption(trustHeadOption(TRUST_HEAD_HELP("For a watch of branches: ")))
  .action((ref: string, f: { trustHead?: string[] }) =>
    withClient(async (c) => {
      const trustHead = parseTrustHeadFlag(f.trustHead);
      if (typeof trustHead === "string") {
        console.error(trustHead);
        process.exitCode = 1;
        return;
      }
      const id = await resolveWatchId(c, ref);
      if (!id) return;
      const res = await c.request({ type: "loop.watch.update", id: randomUUID(), watchId: id, enabled: true, ...(trustHead ? { trustHead } : {}) });
      if (res.type !== "loop.watch.snapshot") return c.printError(res);
      console.log(f.trustHead ? formatWatch(res.watch, res.triggers).join("\n") : formatWatchRow(res.watch));
    }),
  );

watch
  .command("update <watchId>")
  .description("Change who a watch trusts, or vouch for its branches' heads as they are now")
  .option(
    "--trust <login>",
    "Replace the trusted logins with these (repeatable; you are always trusted). Judges the heads it refused again; the heads it trusted are kept when the new list only adds logins",
    collect,
    [],
  )
  .option("--trust-none", "Trust no one but you: empty the list of trusted logins")
  .addOption(trustHeadOption(TRUST_HEAD_HELP("For a watch of branches: ")))
  .action((ref: string, f: { trust: string[]; trustNone?: boolean; trustHead?: string[] }) =>
    withClient(async (c) => {
      const fail = (m: string): void => {
        console.error(m);
        process.exitCode = 1;
      };
      if (f.trust.length === 0 && !f.trustNone && !f.trustHead) return fail("Give --trust <login> (one or more), --trust-none, or --trust-head.");
      if (f.trust.length > 0 && f.trustNone) return fail("Give --trust or --trust-none, not both.");
      const trustHead = parseTrustHeadFlag(f.trustHead);
      if (typeof trustHead === "string") return fail(trustHead);
      const id = await resolveWatchId(c, ref);
      if (!id) return;
      const res = await c.request({
        type: "loop.watch.update",
        id: randomUUID(),
        watchId: id,
        ...(f.trust.length > 0 || f.trustNone ? { spec: { trust: f.trustNone ? [] : f.trust } } : {}),
        ...(trustHead ? { trustHead } : {}),
      });
      if (res.type !== "loop.watch.snapshot") return c.printError(res);
      console.log(formatWatch(res.watch, res.triggers).join("\n"));
    }),
  );

watch
  .command("rm <watchId>")
  .description("Delete a watch (runs it started carry on)")
  .action((ref: string) =>
    withClient(async (c) => {
      const id = await resolveWatchId(c, ref);
      if (!id) return;
      const res = await c.request({ type: "loop.watch.delete", id: randomUUID(), watchId: id });
      if (res.type !== "response.ok") return c.printError(res);
      console.log(`Deleted ${id}.`);
    }),
  );

watch
  .command("poll <watchId>")
  .description("Poll now instead of at the next interval")
  .action((ref: string) =>
    withClient(async (c) => {
      const id = await resolveWatchId(c, ref);
      if (!id) return;
      const res = await c.request({ type: "loop.watch.poll", id: randomUUID(), watchId: id });
      if (res.type !== "loop.watch.snapshot") return c.printError(res);
      const started = res.poll?.started ?? [];
      console.log(started.length === 0 ? "No run started." : `Started ${started.join(", ")} (codeoid loop show <id>).`);
      for (const s of res.poll?.skipped ?? []) console.log(`  skipped: ${s}`);
    }),
  );

/** A watch id from a full id or an unambiguous prefix of the owner's watches. */
async function resolveWatchId(c: Parameters<Parameters<typeof withClient>[0]>[0], ref: string): Promise<string | null> {
  if (/^lw_[0-9a-f-]{36}$/.test(ref)) return ref;
  const res = await c.request({ type: "loop.watch.list", id: randomUUID() });
  if (res.type !== "loop.watch.list.result") {
    c.printError(res);
    return null;
  }
  const hits = res.watches.filter((w) => w.id.startsWith(ref) || w.id.startsWith(`lw_${ref}`));
  if (hits.length === 1) return hits[0]!.id;
  console.error(hits.length === 0 ? `No loop watch matches "${ref}".` : `"${ref}" matches ${hits.length} watches; give more of the id.`);
  process.exitCode = 1;
  return null;
}

/** A run id from a full id or an unambiguous prefix of the owner's runs. */
async function resolveLoopId(c: Parameters<Parameters<typeof withClient>[0]>[0], ref: string): Promise<string | null> {
  if (/^loop_[0-9a-f-]{36}$/.test(ref)) return ref;
  const res = await c.request({ type: "loop.list", id: randomUUID(), limit: 200 });
  if (res.type !== "loop.list.result") {
    c.printError(res);
    return null;
  }
  const hits = res.runs.filter((r) => r.id.startsWith(ref) || r.id.startsWith(`loop_${ref}`));
  if (hits.length === 1) return hits[0]!.id;
  console.error(hits.length === 0 ? `No loop run matches "${ref}".` : `"${ref}" matches ${hits.length} runs; give more of the id.`);
  process.exitCode = 1;
  return null;
}

/** Print each status change until the run ends. */
async function followLoop(c: Parameters<Parameters<typeof withClient>[0]>[0], runId: string): Promise<void> {
  let last = "";
  for (;;) {
    const res = await c.request({ type: "loop.get", id: randomUUID(), runId });
    if (res.type !== "loop.snapshot") return c.printError(res);
    const line = formatLoopRow(res.run) + (res.run.reason ? ` — ${res.run.reason}` : "");
    if (line !== last) console.log(line);
    last = line;
    if (["completed", "budget_exhausted", "blocked", "failed", "cancelled"].includes(res.run.status)) {
      console.log(formatLoop(res.run, res.attempts).join("\n"));
      if (res.run.status !== "completed") process.exitCode = 1;
      return;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

const routine = program
  .command("routine")
  .description("Scheduled and triggered agent runs, with budgets and a check-first gate (docs/routines.md)");

routineSpecOptions(routine.command("add <name>").description("Create a routine"), "add").action((name: string, f: RoutineFlags) =>
  withClient(async (c) => {
    let spec: ReturnType<typeof specFromFlags>;
    try {
      spec = specFromFlags(name, f, "add");
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }
    const res = await c.request({ type: "routine.create", id: randomUUID(), spec: spec as RoutineSpecWire });
    if (res.type !== "routine.snapshot") return c.printError(res);
    console.log(formatRoutine(res.routine).join("\n"));
    if (res.apiToken) printRoutineToken(res.apiToken, res.routine.id);
  }),
);

routineSpecOptions(routine.command("edit <name>").description("Change a routine (only the flags you pass)"), "edit").action(
  (name: string, f: RoutineFlags) =>
    withClient(async (c) => {
      let spec: ReturnType<typeof specFromFlags>;
      try {
        spec = specFromFlags(name, f, "edit");
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      const res = await c.request({ type: "routine.update", id: randomUUID(), routine: name, spec: spec as never });
      if (res.type !== "routine.snapshot") return c.printError(res);
      console.log(formatRoutine(res.routine).join("\n"));
      if (res.apiToken) printRoutineToken(res.apiToken, res.routine.id);
    }),
);

routine
  .command("ls")
  .description("List routines")
  .action(() =>
    withClient(async (c) => {
      const res = await c.request({ type: "routine.list", id: randomUUID() });
      if (res.type !== "routine.list.result") return c.printError(res);
      console.log(formatRoutineList(res.routines).join("\n"));
    }),
  );

routine
  .command("show <name>")
  .description("A routine's configuration and recent runs")
  .option("--runs <n>", "recent runs to show", "5")
  .action((name: string, o: { runs: string }) =>
    withClient(async (c) => {
      const res = await c.request({ type: "routine.get", id: randomUUID(), routine: name, runs: Number(o.runs) });
      if (res.type !== "routine.snapshot") return c.printError(res);
      console.log(formatRoutine(res.routine, res.runs).join("\n"));
    }),
  );

routine
  .command("runs <name>")
  .description("Run history, newest first")
  .option("--limit <n>", "how many", "20")
  .action((name: string, o: { limit: string }) =>
    withClient(async (c) => {
      const res = await c.request({ type: "routine.runs", id: randomUUID(), routine: name, limit: Number(o.limit) });
      if (res.type !== "routine.runs.result") return c.printError(res);
      if (res.runs.length === 0) console.log("No runs yet.");
      for (const run of res.runs) console.log(formatRun(run).join("\n"));
    }),
  );

routine
  .command("run <name>")
  .description("Run a routine now")
  .option("--payload <text>", "data for the run: a session routine's prompt gets it as {{payload}}; a loop routine hands it to the loop's worker as data")
  .option("--wait", "wait for the run to finish and print its outcome")
  .action((name: string, o: { payload?: string; wait?: boolean }) =>
    withClient(async (c) => {
      const res = await c.request({ type: "routine.run", id: randomUUID(), routine: name, ...(o.payload ? { payload: o.payload } : {}) });
      if (res.type !== "routine.run.result") return c.printError(res);
      const runId = res.run.id;
      if (!o.wait || ["skipped", "cancelled"].includes(res.run.status)) {
        console.log(formatRun(res.run).join("\n"));
        return;
      }
      process.stderr.write(`run ${runId.slice(0, 8)} started — waiting`);
      for (;;) {
        await new Promise((r) => setTimeout(r, 2_000));
        // By id, so a busy routine's newer runs can't push this one out of view.
        const got = await c.request({ type: "routine.runs", id: randomUUID(), routine: res.run.routineId, runId });
        if (got.type !== "routine.runs.result") return c.printError(got);
        const run = got.runs[0];
        if (!run) {
          process.stderr.write("\n");
          console.error(`run ${runId.slice(0, 8)} is gone (the routine was deleted, or its history trimmed)`);
          process.exitCode = 1;
          return;
        }
        if (!["queued", "checking", "running"].includes(run.status)) {
          process.stderr.write("\n");
          console.log(formatRun(run).join("\n"));
          if (["failed", "timed_out", "over_budget"].includes(run.status)) process.exitCode = 1;
          return;
        }
        process.stderr.write(".");
      }
    }),
  );

for (const [verb, enabled] of [["pause", false], ["resume", true]] as const) {
  routine
    .command(`${verb} <name>`)
    .description(enabled ? "Resume a paused routine" : "Pause a routine (nothing is deleted)")
    .action((name: string) =>
      withClient(async (c) => {
        const res = await c.request({ type: "routine.update", id: randomUUID(), routine: name, enabled });
        if (res.type !== "routine.snapshot") return c.printError(res);
        console.log(formatRoutineList([res.routine]).slice(1).join("\n"));
      }),
    );
}

routine
  .command("rm <name>")
  .description("Delete a routine and its run history")
  .action((name: string) =>
    withClient(async (c) => {
      const res = await c.request({ type: "routine.delete", id: randomUUID(), routine: name });
      if (res.type !== "response.ok") return c.printError(res);
      console.log(`Deleted routine ${name}.`);
    }),
  );

routine
  .command("cancel <runId>")
  .description("Cancel a queued or running run")
  .action((runId: string) =>
    withClient(async (c) => {
      const res = await c.request({ type: "routine.cancel_run", id: randomUUID(), runId });
      if (res.type !== "response.ok") return c.printError(res);
      console.log(`Cancelled run ${runId}.`);
    }),
  );

routine
  .command("token <name>")
  .description("Mint a new API token (the old one stops working)")
  .action((name: string) =>
    withClient(async (c) => {
      const res = await c.request({ type: "routine.token", id: randomUUID(), routine: name });
      if (res.type !== "routine.token.result") return c.printError(res);
      printRoutineToken(res.apiToken, res.routineId);
    }),
  );

routine
  .command("preview")
  .description("Check a schedule and show its next fire times")
  .option("--cron <expr>", "cron expression")
  .option("--tz <zone>", "IANA timezone for --cron")
  .option("--every <interval>", "interval, e.g. 15m")
  .option("--at <time>", "ISO 8601 with a zone (Z or +08:00)")
  .option("--count <n>", "how many fires", "5")
  .action((o: RoutineFlags & { count: string }) =>
    withClient(async (c) => {
      let schedule: RoutineScheduleWire | null | undefined;
      try {
        schedule = scheduleFromFlags(o);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      if (!schedule) {
        console.error("give a schedule: --cron, --every, or --at");
        process.exitCode = 1;
        return;
      }
      const res = await c.request({ type: "routine.preview", id: randomUUID(), schedule, count: Number(o.count) });
      if (res.type !== "routine.preview.result") return c.printError(res);
      for (const f of res.fires) console.log(`  ${f}  (${relativeTime(f)})`);
    }),
  );

const pack = program.command("pack").description("Manage SDLC packs + registries (docs/pack-loading.md)");

pack
  .command("list")
  .description("List installed + available packs and configured registries")
  .action(() => withClient((c) => c.packList()));

const registry = pack.command("registry").description("Manage pack registries (git repos of packs)");
registry
  .command("add <git-url>")
  .description("Clone/cache a pack registry so its packs become installable")
  .option("--name <name>", "Registry name (default: derived from the URL)")
  .option("--ref <ref>", "Git branch/tag/commit to clone")
  .action((url: string, opts: { name?: string; ref?: string }) => withClient((c) => c.packRegistryAdd(url, opts)));

pack
  .command("install <id>")
  .description("Install a pack — by its registry id, or with --dir treat <id> as a local pack directory")
  .option("--trust", "Trust the pack to run host `command` gates (default: untrusted)")
  .option("--dir", "Interpret <id> as a local pack directory path instead of a registry id")
  .action((id: string, opts: { trust?: boolean; dir?: boolean }) =>
    withClient((c) => c.packInstall(id, { trusted: opts.trust, dir: opts.dir })),
  );

pack
  .command("show <id>")
  .description("Show a pack's phases, roles, gates, and trust state")
  .option(
    "--resolve",
    "Also show each role's effective model binding under this daemon's config (the pre-flight view), plus any phase-level pins",
  )
  .action((id: string, opts: { resolve?: boolean }) =>
    withClient((c) => c.packShow(id, { resolve: opts.resolve })),
  );

pack
  .command("trust <id>")
  .description("Trust an installed pack to run host command gates")
  .option("--off", "Remove trust instead of granting it")
  .action((id: string, opts: { off?: boolean }) => withClient((c) => c.packTrust(id, !opts.off)));

pack
  .command("select <id>")
  .description("Set the default pack (a pipeline created without one uses it). Pass 'none' to clear.")
  .action((id: string) => withClient((c) => c.packSelect(id === "none" ? null : id)));

pack
  .command("remove <id>")
  .description("Uninstall a pack")
  .action((id: string) => withClient((c) => c.packRemove(id)));

// ── Evidence (docs/loop-engineering-design.md §7) ───────────────────────────

program
  .command("evidence <id>")
  .description("Show one evidence record: what a check ran, on which tree, and what it found")
  .option("--full", "Print the whole stored excerpt instead of its last 40 lines")
  .action((id: string, opts: { full?: boolean }) => withClient((c) => c.evidenceShow(id, opts)));

// ── Pipeline runs (docs/pipeline-run.md) ────────────────────────────────────

// ── Settings (the web UI's settings drawer, from a terminal) ───────────────

/** The manifest and current values, or null after printing why not. */
async function fetchSettings(c: TerminalClient): Promise<{ manifest: SettingsManifest; snapshot: SettingsSnapshot } | null> {
  const schema = await c.request({ type: "settings.schema", id: randomUUID() });
  if (schema.type !== "settings.schema.result") {
    c.printError(schema);
    return null;
  }
  const got = await c.request({ type: "settings.get", id: randomUUID() });
  if (got.type !== "settings.get.result") {
    c.printError(got);
    return null;
  }
  return { manifest: schema.manifest, snapshot: got.snapshot };
}

/** Send one patch and say what came of it. */
async function writeSetting(c: TerminalClient, field: SettingField, value: SettingValue): Promise<void> {
  const resp = await c.request({ type: "settings.set", id: randomUUID(), patches: [{ key: field.key, value }] });
  if (resp.type !== "settings.set.result") {
    c.printError(resp);
    process.exitCode = 1;
    return;
  }
  if (!resp.ok) {
    for (const e of resp.errors) console.error(`${e.key}: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  const secret = field.secret || field.kind === "secret";
  console.log(`${field.key} = ${secret ? (value ? "(set)" : "(unset)") : formatSettingValue(resp.snapshot.values[field.key]?.value)}`);
  console.log(appliesNote(field, resp.restartRequired));
}

const settings = program.command("settings").description("Show and change the daemon's settings (the web UI's settings drawer)");

settings
  .command("ls [filter]")
  .description("List settings with their values and where each comes from; filter by key, label or tab")
  .option("--advanced", "include advanced settings")
  .action((filter: string | undefined, opts: { advanced?: boolean }) =>
    withClient(async (c) => {
      const got = await fetchSettings(c);
      if (!got) return;
      for (const line of settingsLines(got.manifest, got.snapshot, { filter, advanced: opts.advanced })) console.log(line);
      console.log(`\nconfig: ${got.snapshot.configPath}   env: ${got.snapshot.envPath}`);
    }),
  );

settings
  .command("get <key>")
  .description("Show one setting: its value, where it comes from, and what it does")
  .action((key: string) =>
    withClient(async (c) => {
      const got = await fetchSettings(c);
      if (!got) return;
      const field = findField(got.manifest, key);
      if (typeof field === "string") {
        console.error(field);
        process.exitCode = 1;
        return;
      }
      for (const line of settingsLines(got.manifest, got.snapshot, { filter: field.key, advanced: true }).filter((l) => l.startsWith(`${field.key} `))) console.log(line);
      console.log(`  ${field.label}: ${field.help}`);
      if (field.options?.length) console.log(`  one of: ${field.options.map((o) => o.value).join(", ")}`);
    }),
  );

settings
  .command("set <key> [value]")
  .description("Change a setting. A secret is read from the terminal (or stdin), never from the command line")
  .action((key: string, raw: string | undefined) =>
    withClient(async (c) => {
      const got = await fetchSettings(c);
      if (!got) return;
      const field = findField(got.manifest, key);
      if (typeof field === "string") {
        console.error(field);
        process.exitCode = 1;
        return;
      }
      if (field.secret || field.kind === "secret") {
        if (raw !== undefined) {
          console.error(`${field.key} is a secret: leave the value off and type it at the prompt (or pipe it in), so it stays out of your shell history.`);
          process.exitCode = 1;
          return;
        }
        const secret = await readSecret(`${field.label}: `);
        if (!secret) {
          console.error(`Nothing entered; nothing changed. To clear it: codeoid settings unset ${field.key}`);
          process.exitCode = 1;
          return;
        }
        await writeSetting(c, field, secret);
        return;
      }
      if (raw === undefined) {
        console.error(`Give a value: codeoid settings set ${field.key} <value>   (clear it with: codeoid settings unset ${field.key})`);
        process.exitCode = 1;
        return;
      }
      const parsed = parseSettingValue(field, raw);
      if ("error" in parsed) {
        console.error(parsed.error);
        process.exitCode = 1;
        return;
      }
      await writeSetting(c, field, parsed.value);
    }),
  );

settings
  .command("unset <key>")
  .description("Clear a setting back to its default")
  .action((key: string) =>
    withClient(async (c) => {
      const got = await fetchSettings(c);
      if (!got) return;
      const field = findField(got.manifest, key);
      if (typeof field === "string") {
        console.error(field);
        process.exitCode = 1;
        return;
      }
      await writeSetting(c, field, null);
    }),
  );

const pipeline = program
  .command("pipeline")
  .description("Run a governed SDLC pipeline from an installed pack (spec → ship, gated)");

pipeline
  .command("run")
  .description("Start a run: create from a pack with a goal, then auto-advance through the phases")
  .requiredOption("--pack <id>", "Installed pack to run")
  .requiredOption("--goal <text>", "The feature / goal seeding the run")
  .option("--workdir <path>", "Repo the phases operate in (default: current directory)")
  .option(
    "--role <spec>",
    'Bind a role to a backend for this run, repeatable: "name:provider[:model]" (e.g. adversary:claude:claude-fable-5). Outranks config maps and pack pins. No *count — pipelines run one session per phase — and no +reads=/+writes=, which a phase does not enforce yet.',
    (value: string, previous: string[] = []) => [...previous, value],
    [] as string[],
  )
  .action((opts: { pack: string; goal: string; workdir?: string; role: string[] }) => {
    // Same grammar as collab `--role` (one grammar everywhere —
    // docs/role-model-binding.md §2.3). The *count rejection is CLI-only — the
    // wire `roleBindings` shape has no count field, so a raw wire client can't
    // express one. The semantic checks (role exists, provider registered)
    // re-run daemon-side so the CLI and the wire path fail identically.
    let roleBindings: Record<string, ModelBinding> | undefined;
    if (opts.role.length > 0) {
      try {
        roleBindings = roleBindingsFromSpecs(opts.role.map(parseRoleSpec));
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
    }
    return withClient((c) => c.pipelineRun(opts.pack, opts.goal, opts.workdir ?? process.cwd(), roleBindings));
  });

pipeline
  .command("list")
  .description("List pipeline runs")
  .action(() => withClient((c) => c.pipelineList()));

pipeline
  .command("status <id>")
  .description("Show a run's phase progress + any pending halt")
  .action((id: string) => withClient((c) => c.pipelineStatus(id)));

pipeline
  .command("approve <id>")
  .description("Approve the halted phase and continue to the next")
  .option("--note <text>", "Optional note recorded as the phase summary")
  .action((id: string, opts: { note?: string }) => withClient((c) => c.pipelineDecide(id, "approve", opts.note)));

pipeline
  .command("reject <id>")
  .description("Reject the halted phase and stop the run")
  .option("--note <text>", "Optional reason")
  .action((id: string, opts: { note?: string }) => withClient((c) => c.pipelineDecide(id, "reject", opts.note)));

pipeline
  .command("revise <id> <feedback...>")
  .description("Re-run the halted phase with your feedback (loop until satisfied, then approve)")
  .action((id: string, feedback: string[]) => withClient((c) => c.pipelineDecide(id, "revise", feedback.join(" "))));

const federation = program
  .command("federation")
  .description("One fleet across machines: make this daemon a hub or a satellite, and list the fleet's machines (docs/federation.md)");

federation
  .command("status")
  .alias("machines")
  .description("List machines in the federated fleet")
  .action(() =>
    withClient(async (c) => {
      const resp = await c.request({ type: "federation.list", id: randomUUID() });
      if (resp.type !== "federation.list.result") {
        process.exitCode = 1;
        return c.printError(resp);
      }
      console.log(`Role: ${resp.role}${resp.machineId ? ` (${resp.machineId})` : ""}`);
      if (resp.machines.length === 0) {
        console.log("No machines registered.");
        return;
      }
      for (const m of resp.machines) {
        const seen = m.lastSeenAt ? new Date(m.lastSeenAt).toISOString() : "never";
        console.log(
          `- ${m.label} (${m.id}) · ${m.role} · ${m.status}${m.trustLevel ? ` · ${m.trustLevel}` : ""} · ${m.sessionCount ?? 0} session(s) · last seen ${seen}`,
        );
      }
    }),
  );

/** The `federation` block of config.json as written (not the resolved config). */
function readFederationBlock(): Record<string, unknown> {
  const path = join(getConfigDir(), "config.json");
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`Existing ${path} is not valid JSON; fix or remove it first.`);
  }
  const fed = (parsed as { federation?: unknown } | null)?.federation;
  return fed && typeof fed === "object" && !Array.isArray(fed) ? { ...(fed as Record<string, unknown>) } : {};
}

async function federationCommand(run: (lib: typeof import("./terminal/federation-cli.js")) => Promise<void>): Promise<void> {
  const lib = await import("./terminal/federation-cli.js");
  try {
    await run(lib);
  } catch (err) {
    console.error(`codeoid federation: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

federation
  .command("join <hub-url>")
  .description("Make this machine a satellite of a hub: registers its own ZeroID machine identity and writes the federation settings")
  .option("--machine-id <id>", "This machine's id on the hub (default: the host name)")
  .option("--label <label>", "Name shown on the hub's fleet board (default: the machine id)")
  .option("--key", "Paste a machine key made elsewhere (fleet:replicate only) instead of registering one")
  .option("--insecure", "Allow plain ws:// to a hub on a private network (a VPN or tailnet)")
  .option("--new-identity", "Register a new machine identity even when one is already stored")
  .action((hubUrl: string, o: { machineId?: string; label?: string; key?: boolean; insecure?: boolean; newIdentity?: boolean }) =>
    federationCommand(async (lib) => {
      const config = loadConfig();
      const suppliedKey = o.key ? (await readSecret("Machine key (zid_sk_...): ")).trim() : undefined;
      if (o.key && !suppliedKey) throw new Error("No key provided.");
      const r = await lib.joinFederation(
        readFederationBlock(),
        { hubUrl, machineId: o.machineId, label: o.label, suppliedKey, insecure: o.insecure, newIdentity: o.newIdentity },
        { zeroidUrl: config.zeroidUrl, ownerKey: config.apiKey },
      );
      const path = writeConfigKeys({ federation: r.block });
      const how = r.identity === "registered" ? "registered a machine identity" : r.identity === "supplied" ? "using the key you gave" : "kept this machine's identity";
      console.log(`Joined ${String(r.block.upstream)} as "${r.machineId}" (${how}: ${r.sub}).`);
      console.log(`Saved to ${path} (mode 600).`);
      for (const n of r.notes) console.log(`Note: ${n}`);
      console.log("Next: restart the daemon here (`codeoid start`), then check `codeoid federation status` on the hub.");
    }),
  );

federation
  .command("hub")
  .description("Make this daemon the federation hub: satellites connect to it at /federation")
  .option("--machine-id <id>", "The hub's machine id (default: hub)")
  .option("--label <label>", "Name shown on the fleet board")
  .action((o: { machineId?: string; label?: string }) =>
    federationCommand(async (lib) => {
      const block = lib.hubFederation(readFederationBlock(), o);
      const path = writeConfigKeys({ federation: block });
      console.log(`This daemon is the federation hub "${String(block.machineId)}". Saved to ${path}.`);
      console.log("Next: restart the daemon (not --local), then on each other machine: codeoid federation join <this daemon's https URL>");
    }),
  );

federation
  .command("leave")
  .description("Run standalone again (a satellite keeps its machine identity for a later join)")
  .action(() =>
    federationCommand(async (lib) => {
      const path = writeConfigKeys({ federation: lib.leaveFederation(readFederationBlock()) });
      console.log(`Federation is off. Saved to ${path}. Restart the daemon to apply.`);
    }),
  );

program.parse();
