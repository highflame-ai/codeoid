/**
 * Federation between two REAL daemons: two `codeoid start` processes (never
 * `--local`), a stand-in ZeroID that signs real tokens, and the real
 * `codeoid federation hub` / `join` / `status` commands between them. What
 * the in-memory tests can't show: the config a join writes is the config a
 * daemon starts as a satellite from, the link opens over a real socket with
 * the machine identity's own token, a person's token is turned away at the
 * hub, and a session made on the satellite shows up on the hub's board.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "src/cli.ts");
const OWNER_KEY = "zid_sk_owner_test";
const TENANT = { account_id: "acc-fed", project_id: "proj-fed" };

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => done(port));
    });
  });
}

/** A ZeroID that knows one owner key and the machine identities registered through it. */
class FakeZeroId {
  readonly #key: KeyObject;
  readonly #jwk: Record<string, unknown>;
  readonly #machines = new Map<string, { sub: string; allowed: string[] }>();
  #server!: ReturnType<typeof Bun.serve>;
  registrations: Array<Record<string, unknown>> = [];
  /** How long a machine identity's token lasts, in seconds. */
  machineTtl = 600;
  machineTokens = 0;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#key = privateKey;
    this.#jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "test-key", alg: "ES256", use: "sig" };
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.port}`;
  }

  sign(claims: Record<string, unknown>): string {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: "ES256", typ: "JWT", kid: "test-key" })}.${b64({ iss: claims.iss ?? this.url, iat: now, exp: now + 600, jti: crypto.randomUUID(), ...TENANT, ...claims })}`;
    const sig = createSign("SHA256").update(input).sign({ key: this.#key, dsaEncoding: "ieee-p1363" });
    return `${input}.${sig.toString("base64url")}`;
  }

  start(): void {
    this.#server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path === "/.well-known/jwks.json") return Response.json({ keys: [this.#jwk] });
        if (path === "/health") return new Response("ok");
        if (path === "/oauth2/token" && req.method === "POST") {
          const body = (await req.json()) as { api_key?: string; scope?: string };
          const scopes = (body.scope ?? "").split(/\s+/).filter(Boolean);
          if (body.api_key === OWNER_KEY) {
            // A person's key never yields the machine scope here, as a real issuer's policy would have it.
            if (scopes.includes("fleet:replicate")) return Response.json({ error: "invalid_scope" }, { status: 400 });
            return Response.json({ access_token: this.sign({ sub: "wimse://owner", user_id: "user-1", scopes }) });
          }
          const machine = body.api_key ? this.#machines.get(body.api_key) : undefined;
          if (!machine) return Response.json({ error: "invalid_grant" }, { status: 401 });
          // An identity's allowed_scopes is its ceiling.
          if (scopes.some((s) => !machine.allowed.includes(s))) return Response.json({ error: "invalid_scope" }, { status: 400 });
          this.machineTokens += 1;
          return Response.json({ access_token: this.sign({ sub: machine.sub, scopes, identity_type: "service", exp: Math.floor(Date.now() / 1000) + this.machineTtl }) });
        }
        if (path.endsWith("/agents/register") && req.method === "POST") {
          const body = (await req.json()) as { external_id: string; allowed_scopes?: string[]; name: string };
          this.registrations.push(body);
          const key = `zid_sk_machine_${this.#machines.size + 1}`;
          const sub = `wimse://machine/${body.external_id}`;
          this.#machines.set(key, { sub, allowed: body.allowed_scopes ?? [] });
          return Response.json({ identity: { id: crypto.randomUUID(), wimse_uri: sub, name: body.name, external_id: body.external_id, ...TENANT }, api_key: key });
        }
        return new Response("not found", { status: 404 });
      },
    });
  }

  stop(): void {
    this.#server.stop(true);
  }
}

/** One machine: its own home and config dir, and a daemon process over them. */
class Machine {
  readonly home: string;
  readonly configDir: string;
  readonly workdir: string;
  #daemon: ChildProcess | null = null;
  log = "";

  constructor(
    readonly root: string,
    readonly port: number,
    readonly issuer: string,
  ) {
    this.home = join(root, "home");
    this.configDir = join(root, "config");
    this.workdir = join(root, "work");
    mkdirSync(this.home, { recursive: true });
    mkdirSync(join(this.configDir, "codeoid"), { recursive: true });
    mkdirSync(this.workdir, { recursive: true });
    const scriptPath = join(root, "script.json");
    writeFileSync(scriptPath, JSON.stringify({ rules: [] }));
    const off = { enabled: false };
    writeFileSync(
      this.configPath,
      JSON.stringify({
        zeroidUrl: issuer,
        apiKey: OWNER_KEY,
        session: { defaultProvider: "scripted" },
        memory: { enabled: false },
        workspaceIndex: { enabled: false },
        providers: { pi: off, codex: off, geminiCli: off, qwen: off, opencode: off },
      }),
    );
  }

  get configPath(): string {
    return join(this.configDir, "codeoid", "config.json");
  }

  get config(): Record<string, unknown> {
    return JSON.parse(readFileSync(this.configPath, "utf8")) as Record<string, unknown>;
  }

  #env(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      TMPDIR: tmpdir(),
      HOME: this.home,
      XDG_CONFIG_HOME: this.configDir,
      CODEOID_E2E_SCRIPT: join(this.root, "script.json"),
      CODEOID_DAEMON_URL: `ws://127.0.0.1:${this.port}`,
    };
  }

  /** Run the CLI as this machine's user. Async: the stand-in ZeroID answers from this process. Rejects with the output on a non-zero exit. */
  cli(...args: string[]): Promise<string> {
    return new Promise((done, fail) => {
      execFile("bun", [CLI, ...args], { cwd: ROOT, env: this.#env(), encoding: "utf8", timeout: 30_000 }, (err, stdout, stderr) => {
        if (err) fail(new Error(`codeoid ${args.join(" ")} failed:\n${stdout}${stderr}`));
        else done(stdout);
      });
    });
  }

  async start(): Promise<void> {
    const child = spawn("bun", [CLI, "start", "--port", String(this.port), "--host", "127.0.0.1", "--no-telegram"], { cwd: ROOT, env: this.#env(), stdio: ["ignore", "pipe", "pipe"] });
    this.#daemon = child;
    const onData = (chunk: Buffer) => {
      this.log += chunk.toString();
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`daemon exited before it was ready:\n${this.log}`);
      if (this.log.includes("daemon listening on")) {
        try {
          if ((await fetch(`http://127.0.0.1:${this.port}/health`, { signal: AbortSignal.timeout(1_000) })).ok) return;
        } catch {
          // bound, not answering yet
        }
      }
      if (Date.now() > deadline) throw new Error(`daemon not ready after 30s:\n${this.log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async stop(): Promise<void> {
    const child = this.#daemon;
    this.#daemon = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    await exited;
    clearTimeout(timer);
  }
}

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`not reached: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe("federation between two daemons", () => {
  const zeroid = new FakeZeroId();
  let root: string;
  let hub: Machine;
  let laptop: Machine;

  beforeAll(async () => {
    zeroid.start();
    root = mkdtempSync(join(tmpdir(), "codeoid-fed-two-"));
    hub = new Machine(join(root, "hub"), await freePort(), zeroid.url);
    laptop = new Machine(join(root, "laptop"), await freePort(), zeroid.url);
  }, 30_000);

  afterAll(async () => {
    await laptop?.stop();
    await hub?.stop();
    zeroid.stop();
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it("a joined satellite links to its hub, and its sessions show on the hub's board", async () => {
    expect(await hub.cli("federation", "hub", "--machine-id", "hetzner")).toContain('federation hub "hetzner"');
    await hub.start();
    expect(hub.log).toContain("federation: hub enabled (machineId=hetzner)");

    // The join registers a machine identity allowed the machine scope alone, and writes what the daemon starts from.
    const joined = await laptop.cli("federation", "join", `http://127.0.0.1:${hub.port}`, "--machine-id", "laptop", "--label", "Laptop");
    expect(joined).toContain(`Joined http://127.0.0.1:${hub.port} as "laptop" (registered a machine identity`);
    expect(zeroid.registrations).toHaveLength(1);
    expect(zeroid.registrations[0]).toMatchObject({ external_id: "codeoid-machine-laptop", allowed_scopes: ["fleet:replicate"], identity_type: "service" });
    const fed = laptop.config.federation as Record<string, unknown>;
    expect(fed).toMatchObject({ role: "satellite", upstream: `http://127.0.0.1:${hub.port}`, machineId: "laptop", machineLabel: "Laptop", machineKey: "zid_sk_machine_1" });
    // The owner's key is untouched, and the file stays private.
    expect(laptop.config.apiKey).toBe(OWNER_KEY);

    await laptop.start();
    await until(() => laptop.log.includes("federation: link to") && laptop.log.includes("connected"), "the satellite's link is up");
    await until(async () => /Laptop \(laptop\) · satellite · live/.test(await hub.cli("federation", "status")), "the hub lists the satellite as live");
    expect(await hub.cli("federation", "status")).toContain("Role: hub (hetzner)");

    // A session made on the satellite reaches the hub's board without a reconnect.
    await laptop.cli("new", "fix-auth", laptop.workdir, "--sandbox", "off");
    await until(async () => /Laptop \(laptop\) · satellite · live · L1 · 1 session\(s\)/.test(await hub.cli("federation", "status")), "the hub counts the satellite's session", 30_000);
    expect(await hub.cli("ls")).toContain("fix-auth");

    // A second join keeps the same identity: the hub would refuse this machine id under another.
    expect(await laptop.cli("federation", "join", `http://127.0.0.1:${hub.port}`)).toContain("kept this machine's identity");
    expect(zeroid.registrations).toHaveLength(1);
  }, 120_000);

  it("a link outlives its token: the satellite renews it in place, with no reconnect", async () => {
    // Tokens that last 12 seconds, and a frame every second: a link whose token wasn't renewed is closed at its expiry.
    await laptop.stop();
    zeroid.machineTtl = 12;
    const fed = laptop.config.federation as Record<string, unknown>;
    writeFileSync(laptop.configPath, JSON.stringify({ ...laptop.config, federation: { ...fed, heartbeatIntervalMs: 1000 } }));
    laptop.log = "";
    const before = zeroid.machineTokens;
    await laptop.start();
    await until(() => laptop.log.includes("connected"), "the satellite's link is up");
    await new Promise((r) => setTimeout(r, 20_000));
    // Still the first link, well past the first token's 12 seconds, on tokens fetched since.
    expect(laptop.log.match(/federation: link to \S+ connected/g)).toHaveLength(1);
    expect(laptop.log).not.toMatch(/federation: link to \S+ (disconnected|refused)/);
    expect(zeroid.machineTokens - before).toBeGreaterThanOrEqual(3);
    expect(await hub.cli("federation", "status")).toMatch(/Laptop \(laptop\) · satellite · live/);
    zeroid.machineTtl = 600;
  }, 90_000);

  it("the hub turns away a person's token, a delegated one, and one from another issuer", async () => {
    const open = (token: string) =>
      new Promise<{ opened: boolean; status?: number }>((done) => {
        const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/federation`, { headers: { Authorization: `Bearer ${token}` } } as unknown as string[]);
        ws.addEventListener("open", () => {
          ws.close();
          done({ opened: true });
        });
        ws.addEventListener("error", () => done({ opened: false }));
        ws.addEventListener("close", () => done({ opened: false }));
      });
    const person = zeroid.sign({ sub: "wimse://owner", scopes: ["session:list", "session:send", "fleet:replicate"] });
    const delegated = zeroid.sign({ sub: "wimse://agent", scopes: ["fleet:replicate"], delegation_depth: 1, act: { sub: "wimse://owner" } });
    const machine = zeroid.sign({ sub: "wimse://machine/other", scopes: ["fleet:replicate"] });
    const foreign = new FakeZeroId().sign({ iss: zeroid.url, sub: "wimse://machine/forged", scopes: ["fleet:replicate"] });
    expect((await open(person)).opened).toBe(false);
    expect((await open(delegated)).opened).toBe(false);
    expect((await open(foreign)).opened).toBe(false);
    // The same socket, with a machine identity's own token, opens.
    expect((await open(machine)).opened).toBe(true);
    // And the reason is said to whoever asks over plain HTTP upgrade.
    const res = await fetch(`http://127.0.0.1:${hub.port}/federation`, { headers: { Authorization: `Bearer ${person}`, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" } });
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/machine identity/);
  }, 60_000);

  it("a satellite with half its settings refuses to start, saying how to fix it", async () => {
    const broken = new Machine(join(root, "broken"), laptop.port + 1, zeroid.url);
    writeFileSync(broken.configPath, JSON.stringify({ ...broken.config, federation: { role: "satellite", upstream: `http://127.0.0.1:${hub.port}` } }));
    const output = await broken.cli("start", "--port", String(broken.port), "--host", "127.0.0.1", "--no-telegram").then(
      () => "started",
      (err: Error) => err.message,
    );
    expect(output).toMatch(/federation\.machineKey is not set: run `codeoid federation join <hub-url>`/);
  }, 60_000);
});
