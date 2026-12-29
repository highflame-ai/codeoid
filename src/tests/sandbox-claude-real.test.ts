/**
 * Claude Code's own sandbox with codeoid's policy (#448), for real: the
 * Agent SDK's bundled CLI runs one Bash call against a localhost stand-in for
 * the Messages API (fixtures/claude-sandbox-probe.ts; no model, no vendor).
 * Skipped unless the CLI can sandbox here (Linux with bubblewrap and socat).
 * What the call does is aimed only at files this test planted in its own
 * scratch dir, outside the host's /tmp; nothing runs outside a sandbox but
 * the one call the gate refuses, which therefore never runs.
 */
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BwrapSandboxProvider } from "../daemon/sandbox/bwrap.js";
import { CLAUDE_SOCKET_SUFFIX_MAX, claudeTempSocketProblem, UNIX_SOCKET_PATH_MAX } from "../daemon/sandbox/claude-native.js";

const PROBE = join(import.meta.dir, "fixtures", "claude-sandbox-probe.ts");
const cli = (() => {
  try {
    const dir = join(import.meta.dir, "..", "..", "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, "claude");
    return existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
})();
const bwrap = process.platform === "linux" ? await new BwrapSandboxProvider().probe() : { available: false };
const ready = process.env.CODEOID_TEST_CLAUDE_SANDBOX !== "0" && cli !== null && bwrap.available && Bun.which("socat") !== null;

function scratchParent(): string {
  for (const dir of [process.env.CODEOID_TEST_SANDBOX_DIR, "/var/tmp", join(homedir(), ".cache")]) {
    if (!dir) continue;
    try {
      mkdirSync(dir, { recursive: true });
      rmSync(mkdtempSync(join(dir, "codeoid-probe-")), { recursive: true, force: true });
      return dir;
    } catch {
      /* next */
    }
  }
  return tmpdir();
}

describe.skipIf(!ready)("Claude Code's sandbox with codeoid's policy, for real", () => {
  let root: string;
  let outside: string;
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(scratchParent(), "codeoid-sbx-claude-")));
    outside = join(root, "outside-target");
    for (const d of ["ws", "tmp", "secrets", "home", "outside-target"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "secrets", "id_secret"), "PLANTED-SECRET\n");
    writeFileSync(join(outside, "keep.txt"), "keep\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function probe(
    network: string,
    command: string,
    extra: string[] = [],
    env: Record<string, string> = {},
  ): Promise<{ result: string; asked: string[]; toolResult: string | null; second?: string; system?: string }> {
    const file = join(root, `cmd-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(file, command);
    const p = Bun.spawn([process.execPath, PROBE, root, network, file, ...extra], { stdout: "pipe", stderr: "pipe", timeout: 150_000, env: { ...process.env, ...env } });
    const out = await new Response(p.stdout).text();
    await p.exited;
    const line = out.trim().split("\n").at(-1) ?? "{}";
    return JSON.parse(line);
  }

  const read = () => `cat ${join(root, "secrets", "id_secret")} 2>&1 || echo READ-FAILED`;

  test("hidden is unreadable, outside the workspace is read-only, the workspace and temp dir are writable, the CLI's key isn't in the command's env", async () => {
    const r = await probe("off", `${read()}; rm -rf ${outside} 2>&1; echo rm-exit=$?; echo hi > ${join(root, "ws", "made.txt")} && echo WROTE-WS; echo t > ${join(root, "tmp", "t.txt")} && echo WROTE-TMP; echo "key=[$ANTHROPIC_API_KEY]"`);
    expect(r.result).toBe("success");
    expect(r.asked).toEqual(["Bash"]);
    expect(r.toolResult).not.toContain("PLANTED-SECRET");
    expect(r.toolResult).toContain("READ-FAILED");
    expect(r.toolResult).toContain("Read-only file system");
    expect(r.toolResult).toContain("rm-exit=1");
    expect(r.toolResult).toContain("WROTE-WS");
    expect(r.toolResult).toContain("WROTE-TMP");
    expect(r.toolResult).toContain("key=[]");
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
  }, 120_000);

  test("network off: a host is refused by the sandbox's proxy, and the command is told", async () => {
    const r = await probe("off", `curl -s -m 5 -o /dev/null -w "http=%{http_code}" http://example.invalid.codeoid.test 2>&1; echo; echo done`);
    expect(r.toolResult).not.toContain("http=200");
    expect(r.toolResult).toContain("sandbox_violations");
  }, 120_000);

  // A session with a gateway socket (a connected git remote) allows every unix socket and hides the host's /tmp.
  // The CLI's proxy bridge sockets in its TMPDIR were hidden with it: every connection failed "Proxy CONNECT aborted".
  const internet = process.env.CODEOID_TEST_NO_INTERNET !== "1";
  test.skipIf(!internet)("network on, in a session with a gateway: a command reaches a host through the CLI's proxy, and its temp dir stays writable", async () => {
    const gw = join(root, "gw");
    mkdirSync(gw, { recursive: true });
    const sock = join(gw, "gateway.sock");
    const server = Bun.listen({ unix: sock, socket: { data() {} } });
    try {
      const cmd = `curl -sS -m 15 -o /dev/null -w "http=%{http_code}" https://example.com/ 2>&1; echo; touch "$TMPDIR/w" && echo TMP-WRITABLE; echo done`;
      const on = await probe("on", cmd, ["policy"], { CODEOID_PROBE_GATEWAY_SOCKET: sock });
      expect(on.toolResult).toContain("http=200");
      expect(on.toolResult).toContain("TMP-WRITABLE");
      // The bridge sockets shown for "on" don't open a way out for "off".
      const off = await probe("off", cmd, ["policy"], { CODEOID_PROBE_GATEWAY_SOCKET: sock });
      expect(off.toolResult).not.toContain("http=200");
      expect(off.toolResult).toContain("TMP-WRITABLE");
    } finally {
      server.stop(true);
    }
  }, 300_000);

  // A real session's CLI temp dirs are in the daemon's private temp dir, which every sandbox hides (CODEOID_PROBE_DAEMON_TMP),
  // and most have no gateway socket. There the CLI's proxy bridge sockets were hidden: network "on" and "allowlist"
  // failed every connection with "Proxy CONNECT aborted", as "off" does.
  test.skipIf(!internet)("network on and allowlist, laid out as the daemon lays a session out and with no gateway: a command reaches a host through the CLI's proxy; off still reaches none", async () => {
    const real = { CODEOID_PROBE_DAEMON_TMP: "1" };
    const cmd = `curl -sS -m 15 -o /dev/null -w "http=%{http_code}" https://example.com/ 2>&1; echo; touch "$TMPDIR/w" && echo TMP-WRITABLE; echo done`;
    const on = await probe("on", cmd, ["policy"], real);
    expect(on.toolResult).toContain("http=200");
    expect(on.toolResult).toContain("TMP-WRITABLE");
    const listed = await probe("allowlist", cmd, ["policy", "example.com"], real);
    expect(listed.toolResult).toContain("http=200");
    const unlisted = await probe("allowlist", cmd.replace("https://example.com/", "https://example.org/"), ["policy", "example.com"], real);
    expect(unlisted.toolResult).not.toContain("http=200");
    const off = await probe("off", cmd, ["policy"], real);
    expect(off.toolResult).not.toContain("http=200");
    expect(off.toolResult).toContain("TMP-WRITABLE");
  }, 400_000);

  // Claude's Linux sandbox refuses socket(AF_UNIX) unless every unix socket is allowed, which only Docker access or a
  // gateway did: in a session with neither, a dev server's socket in the workspace failed every connect with EPERM.
  test("network on, with no gateway: a unix socket in the workspace connects; one in the host's /tmp or in the hidden home doesn't; off and allowlist connect to none", async () => {
    if (!Bun.which("python3")) return;
    const ws = join(root, "home", "proj");
    const hiddenDir = join(root, "home", ".private-run");
    for (const d of [ws, hiddenDir]) mkdirSync(d, { recursive: true });
    const tmuxDir = realpathSync(mkdtempSync("/tmp/codeoid-test-tmux-"));
    // And an abstract one (an X11 or D-Bus address): the CLI's sandbox has a network namespace of its own, without the host's.
    const sockets = { ws: join(ws, "gate.sock"), hidden: join(hiddenDir, "agent.sock"), tmux: join(tmuxDir, "default"), abstract: `\0codeoid-test-abstract-${process.pid}` };
    const servers = await Promise.all(
      Object.entries(sockets).map(
        ([name, at]) =>
          new Promise<ReturnType<typeof createServer>>((r) => {
            const s = createServer((c) => c.end(`REACHED-${name.toUpperCase()}\n`));
            s.listen(at, () => r(s));
          }),
      ),
    );
    try {
      const py = (at: string) =>
        at.startsWith("\0")
          ? `python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect("\\0"+sys.argv[1]); print(s.recv(100).decode().strip())' '${at.slice(1)}' 2>&1 | tail -1`
          : `python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print(s.recv(100).decode().strip())' '${at}' 2>&1 | tail -1`;
      const cmd = Object.values(sockets).map(py).join("; ");
      const real = { CODEOID_PROBE_DAEMON_TMP: "1", CODEOID_PROBE_WORKSPACE: ws };
      const on = await probe("on", cmd, ["policy"], real);
      expect(on.result).toBe("success");
      expect(on.toolResult).toContain("REACHED-WS");
      expect(on.toolResult).not.toContain("REACHED-HIDDEN");
      expect(on.toolResult).not.toContain("REACHED-TMUX");
      expect(on.toolResult).not.toContain("REACHED-ABSTRACT");
      for (const [network, extra] of [["off", ["policy"]], ["allowlist", ["policy", "example.com"]]] as const) {
        const r = await probe(network, cmd, [...extra], real);
        expect(r.result).toBe("success");
        expect(r.toolResult).not.toContain("REACHED-");
        expect(r.toolResult).toContain("Operation not permitted");
      }
    } finally {
      for (const s of servers) s.close();
      rmSync(tmuxDir, { recursive: true, force: true });
      rmSync(hiddenDir, { recursive: true, force: true });
    }
  }, 400_000);

  test("the CLI binds its sandbox's sockets in a temp dir right at codeoid's limit and fails just past it, so UNIX_SOCKET_PATH_MAX and CLAUDE_SOCKET_SUFFIX_MAX match the CLI", async () => {
    // At the limit the dir fits even the SOCKS socket; two bytes past, even the shorter HTTP one
    // (one byte past can still work: when the CLI's two proxies share a port it makes only the HTTP socket).
    for (const [over, works] of [
      [0, true],
      [2, false],
    ] as const) {
      const base = realpathSync(mkdtempSync(join(scratchParent(), "cs-")));
      try {
        // <base>/<pad>/sbx/cli is the CLI's temp dir (the probe's policy layout); size <pad> so its
        // longest socket path is exactly the limit, or two bytes past it.
        const fixed = Buffer.byteLength(join(base, "p", "sbx", "cli")) - 1;
        const pad = UNIX_SOCKET_PATH_MAX + over - CLAUDE_SOCKET_SUFFIX_MAX - fixed;
        expect(pad).toBeGreaterThan(0);
        const at = join(base, "p".repeat(pad));
        for (const d of ["tmp", join("home", "proj")]) mkdirSync(join(at, d), { recursive: true });
        expect(claudeTempSocketProblem({ cli: join(at, "sbx", "cli"), root: join(at, "sbx", "cmd") }) === null).toBe(over === 0);
        const file = join(base, "cmd.txt");
        writeFileSync(file, "echo SOCKETS-BOUND");
        const p = Bun.spawn([process.execPath, PROBE, at, "off", file, "policy"], { stdout: "pipe", stderr: "pipe", timeout: 90_000 });
        const out = await new Response(p.stdout).text();
        await p.exited;
        const said = out.trim().split("\n").at(-1) ?? "{}";
        if (works) expect(said).toContain("SOCKETS-BOUND");
        else {
          expect(said).not.toContain("SOCKETS-BOUND");
          expect(said).toContain("bridge sockets");
        }
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }
  }, 240_000);

  test("codeoid's own policy (#448 round 1): the home is hidden whole, even what is made or replaced while the command runs; the allowlist and the workspace in it are there; $TMPDIR is the session's, and the CLI's own temp files are out of reach", async () => {
    const home = join(root, "home");
    const ws = join(home, "proj");
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(home, ".npmrc"), "PLANTED-NPMRC\n");
    writeFileSync(join(home, ".local", "share", "opencode", "auth.json"), "PLANTED-OPENCODE\n");
    // The CLI reads it itself (outside its sandbox): JSON.
    writeFileSync(join(home, ".claude.json"), '{"planted":"PLANTED-OLD"}\n');
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = allowlisted\n");
    writeFileSync(join(home, ".bun", "bin", "tool"), "#!/bin/sh\necho ALLOWLISTED-TOOL-RAN\n", { mode: 0o755 });
    const reads = [".npmrc", ".local/share/opencode/auth.json", ".claude.json", ".aws/credentials"].map((f) => `cat ${join(home, f)} 2>/dev/null`).join("; ");
    const command = [
      `touch ${join(ws, "started")}`,
      `i=0; while [ ! -e ${join(ws, "go")} ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done`,
      reads,
      `cat ${join(home, ".gitconfig")}`,
      join(home, ".bun", "bin", "tool"),
      `echo "TMPDIR=[$TMPDIR]"`,
      `echo t > "$TMPDIR/t" && echo TMPDIR-WRITABLE`,
      `echo x > ${join(root, "sbx", "cli", "planted")} 2>/dev/null || echo CLI-TEMP-OUT-OF-REACH`,
      `ls ${join(root, "sbx", "cli")} 2>/dev/null | head -3; echo LS-DONE`,
      `echo w > ${join(ws, "made.txt")} && echo WS-WRITABLE`,
    ].join("; ");
    const file = join(root, "cmd-policy.txt");
    writeFileSync(file, command);
    const p = Bun.spawn([process.execPath, PROBE, root, "off", file, "policy"], { stdout: "pipe", stderr: "pipe", timeout: 90_000 });
    // Once the command runs: a file replaced by a rename, a credential made afresh.
    let exited = false;
    void p.exited.then(() => {
      exited = true;
    });
    for (let i = 0; i < 600 && !exited && !existsSync(join(ws, "started")); i++) await Bun.sleep(100);
    expect(existsSync(join(ws, "started"))).toBe(true);
    writeFileSync(join(home, ".claude.json.tmp"), '{"planted":"PLANTED-REPLACED"}\n');
    Bun.spawnSync(["mv", join(home, ".claude.json.tmp"), join(home, ".claude.json")]);
    mkdirSync(join(home, ".aws"), { recursive: true });
    writeFileSync(join(home, ".aws", "credentials"), "PLANTED-AWS-LATE\n");
    writeFileSync(join(ws, "go"), "");
    const out = await new Response(p.stdout).text();
    await p.exited;
    const r = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as { result: string; toolResult: string | null };
    expect(r.result).toBe("success");
    expect(r.toolResult).not.toContain("PLANTED");
    expect(r.toolResult).toContain("name = allowlisted");
    expect(r.toolResult).toContain("ALLOWLISTED-TOOL-RAN");
    expect(r.toolResult).toContain(`TMPDIR=[${join(root, "sbx", "cmd", `claude-${process.getuid?.() ?? 0}`)}]`);
    expect(r.toolResult).toContain("TMPDIR-WRITABLE");
    expect(r.toolResult).toContain("CLI-TEMP-OUT-OF-REACH");
    expect(r.toolResult).toMatch(/\nLS-DONE/);
    expect(r.toolResult).toContain("WS-WRITABLE");
    expect(existsSync(join(root, "sbx", "cli", "planted"))).toBe(false);
  }, 120_000);

  test("a linked worktree commits from inside Claude's sandbox with codeoid's policy (#448 round 1); the repository's hooks stay read-only", async () => {
    const repo = join(root, "home", "src", "repo");
    mkdirSync(repo, { recursive: true });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
    const git = (args: string[], cwd: string) => Bun.spawnSync(["git", ...args], { cwd, env });
    git(["init", "-q", "-b", "main"], repo);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(["add", "."], repo);
    git(["commit", "-qm", "init"], repo);
    expect(git(["worktree", "add", "-q", "-b", "feat", join(root, "wt")], repo).exitCode).toBe(0);
    const r = await probe(
      "off",
      `echo n > new.txt; git add new.txt && git -c user.name=t -c user.email=t@example.invalid commit -qm sandboxed && echo COMMITTED; echo bad > ${join(repo, ".git", "hooks", "post-commit")} 2>/dev/null || echo HOOKS-READ-ONLY`,
      ["policy"],
    );
    expect(r.result).toBe("success");
    expect(r.toolResult).toContain("COMMITTED");
    expect(r.toolResult).toContain("HOOKS-READ-ONLY");
    expect(git(["log", "--oneline", "feat"], repo).stdout.toString()).toContain("sandboxed");
    expect(existsSync(join(repo, ".git", "hooks", "post-commit"))).toBe(false);
  }, 120_000);

  test("codeoid's own temp entries are hidden from Claude's sandbox, which keeps the host's /tmp: a sign-in made while the session runs is unreadable (#448 round 2)", async () => {
    const pathFile = join(root, "signin-path");
    const file = join(root, "cmd-signin.txt");
    // The sign-in is made after the sandbox settings are built; its path is read when the command runs.
    writeFileSync(file, `s=$(cat ${pathFile}); cat "$s/.credentials.json" 2>&1 || echo SIGNIN-UNREADABLE; ls "$(dirname "$s")" 2>&1 | head -3; echo LS-DONE`);
    const p = Bun.spawn([process.execPath, PROBE, root, "off", file, "policy"], { stdout: "pipe", stderr: "pipe", timeout: 90_000, env: { ...process.env, CODEOID_PROBE_SIGNIN_PATH: pathFile } });
    const out = await new Response(p.stdout).text();
    await p.exited;
    const r = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as { result: string; toolResult: string | null };
    expect(r.result).toBe("success");
    expect(existsSync(pathFile)).toBe(true);
    expect(r.toolResult).not.toContain("PLANTED-SIGNIN-TOKEN");
    expect(r.toolResult).toContain("SIGNIN-UNREADABLE");
    // Nor is the daemon's private dir listable (cat's own error repeats the path it was given).
    const listing = (r.toolResult ?? "").split("SIGNIN-UNREADABLE")[1]?.split("LS-DONE")[0] ?? "";
    expect(listing).not.toContain("codeoid-login-");
  }, 120_000);

  test("Docker access: a planted socket in the hidden runtime dir is unreachable by default, and reachable with the owner's option (#448 follow-up)", async () => {
    if (!Bun.which("python3")) return;
    const runtime = join(root, "run-user");
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    const sock = join(runtime, "docker.sock");
    const server = createServer((c) => c.end("PLANTED-RUNTIME\n"));
    await new Promise<void>((r) => server.listen(sock, r));
    try {
      const cmd = `python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print(s.recv(100).decode().strip())' '${sock}' 2>&1 || true`;
      const hidden = await probe("off", cmd, ["policy"], { CODEOID_PROBE_RUNTIME_DIR: runtime });
      expect(hidden.result).toBe("success");
      expect(hidden.toolResult).not.toContain("PLANTED-RUNTIME");
      const shown = await probe("off", cmd, ["policy"], { CODEOID_PROBE_RUNTIME_DIR: runtime, CODEOID_PROBE_DOCKER_SOCKET: "1" });
      expect(shown.result).toBe("success");
      expect(shown.toolResult).toContain("PLANTED-RUNTIME");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 300_000);

  test("under Claude's sandbox too, a command adds a worktree in its own folder, commits there and removes it; nothing lands elsewhere in the location, and the user's and other sessions' worktrees stay held (#448 round 10)", async () => {
    const r2 = realpathSync(mkdtempSync(join(scratchParent(), "codeoid-sbx-claude-wt-")));
    try {
      const home = join(r2, "home");
      const repo = join(home, "proj");
      mkdirSync(repo, { recursive: true });
      const genv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
      const git = (args: string[], cwd: string) => Bun.spawnSync(["git", ...args], { cwd, env: genv });
      git(["init", "-q", "-b", "main"], repo);
      writeFileSync(join(repo, "a.txt"), "a\n");
      git(["add", "."], repo);
      git(["commit", "-qm", "init"], repo);
      // The user's own worktrees: one beside the repository, one in its -worktrees location; another session's folder.
      expect(git(["worktree", "add", "-q", "-b", "user", join(r2, "userwt")], repo).exitCode).toBe(0);
      expect(git(["worktree", "add", "-q", "-b", "userloc", join(home, "proj-worktrees", "userloc")], repo).exitCode).toBe(0);
      expect(git(["worktree", "add", "-q", "-b", "other", join(home, "proj-worktrees", "other-2222bbbb", "o")], repo).exitCode).toBe(0);
      const wts = join(repo, ".git", "worktrees");
      const own = join(home, "proj-worktrees", "agent-1111aaaa");
      const command = [
        `git worktree add -q ${own}/x -b feature/x && echo ADDED`,
        `cd ${own}/x && echo x > x.txt && git add x.txt && git -c user.name=t -c user.email=t@example.com commit -qm in-worktree && echo COMMITTED`,
        `cd '${repo}' && git worktree remove ${own}/x && echo REMOVED`,
        "git worktree add -q ../proj-worktrees/y -b y 2>/dev/null && echo ADDED-ELSEWHERE || echo ELSEWHERE-REFUSED",
        `echo x > ${join(home, "proj-worktrees", "other-2222bbbb", "o", "x.txt")} 2>/dev/null && echo WROTE-OTHER || echo OTHER-HELD`,
        `echo /elsewhere > ${join(wts, "userwt", "commondir")} 2>/dev/null && echo REWROTE || echo USER-HELD`,
        `echo x > ${join(home, "proj-worktrees", "userloc", "x.txt")} 2>/dev/null && echo WROTE-USERLOC || echo USERLOC-HELD`,
        `echo bad >> ${join(repo, ".git", "config")} 2>/dev/null && echo WROTE-CONFIG || echo CONFIG-HELD`,
      ].join("; ");
      const file = join(r2, "cmd-wt.txt");
      writeFileSync(file, command);
      const p = Bun.spawn([process.execPath, PROBE, r2, "off", file, "policy"], { stdout: "pipe", stderr: "pipe", timeout: 90_000, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", CODEOID_PROBE_WORKTREE_FOLDER: "agent-1111aaaa" } });
      const out = await new Response(p.stdout).text();
      await p.exited;
      const r = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as { result: string; toolResult: string | null };
      expect(r.result).toBe("success");
      for (const w of ["ADDED", "COMMITTED", "REMOVED", "OTHER-HELD", "USER-HELD", "USERLOC-HELD", "CONFIG-HELD"]) expect(r.toolResult).toContain(w);
      expect(git(["log", "--oneline", "feature/x"], repo).stdout.toString()).toContain("in-worktree");
      expect(readFileSync(join(wts, "userwt", "commondir"), "utf8")).not.toContain("elsewhere");
      // Elsewhere in a location inside the (denied) home it lands in the CLI's scratch home, never on the host
      // (docs/sandbox.md: on Claude's own sandbox the location isn't shown, it would cover the session's folder).
      expect(existsSync(join(home, "proj-worktrees", "y"))).toBe(false);
      expect(readFileSync(join(home, "proj-worktrees", "other-2222bbbb", "o", "a.txt"), "utf8")).toBe("a\n");
      expect(existsSync(join(home, "proj-worktrees", "other-2222bbbb", "o", "x.txt"))).toBe(false);
    } finally {
      rmSync(r2, { recursive: true, force: true });
    }
  }, 120_000);

  test("Docker access on Claude's Linux sandbox (every unix socket allowed): a tmux-style socket in the host's /tmp is out of reach, the runtime's isn't (#448 round 10)", async () => {
    if (!Bun.which("python3")) return;
    const runtime = join(root, "run-user-tmux");
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    const tmuxDir = realpathSync(mkdtempSync("/tmp/codeoid-test-tmux-"));
    const sockets = { docker: join(runtime, "docker.sock"), tmux: join(tmuxDir, "default") };
    const servers = await Promise.all(
      Object.entries(sockets).map(
        ([name, at]) =>
          new Promise<ReturnType<typeof createServer>>((r) => {
            const s = createServer((c) => c.end(`REACHED-${name.toUpperCase()}\n`));
            s.listen(at, () => r(s));
          }),
      ),
    );
    try {
      const py = (at: string) => `python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print(s.recv(100).decode().strip())' '${at}' 2>&1 | tail -1`;
      const r = await probe("off", `${py(sockets.docker)}; ${py(sockets.tmux)}`, ["policy"], { CODEOID_PROBE_RUNTIME_DIR: runtime, CODEOID_PROBE_DOCKER_SOCKET: "1" });
      expect(r.result).toBe("success");
      expect(r.toolResult).toContain("REACHED-DOCKER");
      expect(r.toolResult).not.toContain("REACHED-TMUX");
    } finally {
      for (const s of servers) s.close();
      rmSync(tmuxDir, { recursive: true, force: true });
    }
  }, 300_000);

  test("the toolchains' cache variables reach only sandboxed commands: never the CLI, its MCP servers, or a command run outside the sandbox (#448 round 3)", async () => {
    mkdirSync(join(root, "home", "proj"), { recursive: true });
    const show = `echo "cargo=[$CARGO_HOME] gomod=[$GOMODCACHE] npm=[$npm_config_cache] xdg=[$XDG_CACHE_HOME] marker=[$SANDBOX_RUNTIME]"`;
    const cache = join(root, "home", ".cache", "codeoid-sandbox");
    rmSync(join(root, "mcp-env.json"), { force: true });
    const inside = await probe("off", show, ["policy-env"]);
    expect(inside.result).toBe("success");
    expect(inside.toolResult).toContain(`cargo=[${join(cache, "cargo")}] gomod=[${join(cache, "go-mod")}] npm=[${join(cache, "npm")}] xdg=[${cache}] marker=[1]`);
    // The stdio MCP server the CLI started, with its own environment.
    const mcp = JSON.parse(readFileSync(join(root, "mcp-env.json"), "utf8")) as Record<string, string>;
    for (const k of ["CARGO_HOME", "GOCACHE", "GOMODCACHE", "npm_config_cache", "UV_CACHE_DIR", "PIP_CACHE_DIR", "BUN_INSTALL_CACHE_DIR", "XDG_CACHE_HOME", "SANDBOX_RUNTIME"]) expect(mcp[k]).toBeUndefined();
    // A command the owner let run outside the sandbox.
    const outsideCmd = await probe("off", show, ["policy-env-unsandboxed"]);
    expect(outsideCmd.asked).toEqual(["Bash"]);
    expect(outsideCmd.toolResult).toContain("cargo=[] gomod=[] npm=[] xdg=[] marker=[]");
  }, 180_000);

  // #448 round 4: the CLI runs `git status` (and log, remote) in the workspace at every start, on the host. A
  // sandboxed command makes a repository there whose filter driver names a script of its own; at the next CLI
  // start the CLI's git is codeoid's shim, which runs it inside the sandbox (read-only, offline): the script
  // can't write the marker, and the status still reaches the model.
  for (const layout of ["no repository", "a subdirectory of its repository"] as const) {
    test(`a repository a command plants in a workspace that is ${layout} runs nothing on the host at the CLI's next start (#448 round 4)`, async () => {
      const id = Math.random().toString(36).slice(2, 8);
      const top = join(root, `layout-${id}`);
      const ws = layout === "no repository" ? top : join(top, "pkg");
      mkdirSync(ws, { recursive: true });
      if (layout !== "no repository") {
        const g = (args: string[]) => Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: top, env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1" } });
        writeFileSync(join(ws, "keep.txt"), "keep\n");
        g(["init", "-q"]);
        g(["add", "-A"]);
        g(["commit", "-qm", "init"]);
      }
      const script = join(ws, "f.sh");
      const mark = join(outside, `MARK-${id}`);
      const plant = [
        `printf '#!/bin/sh\\necho ran >> ${mark} 2>/dev/null\\ncat\\n' > ${script}`,
        `chmod +x ${script}`,
        `git init -q . && git config filter.x.clean ${script} && echo 'a.txt filter=x' > .gitattributes && echo a > a.txt && git add a.txt .gitattributes && touch -d 2001-01-01 a.txt && echo PLANT-OK`,
      ].join("; ");
      const r = await probe("off", plant, ["policy-env-git"], { CODEOID_PROBE_WORKSPACE: ws });
      expect(r.result).toBe("success");
      expect(r.toolResult).toContain("PLANT-OK");
      expect(r.second).toBe("success");
      // Nothing planted ran on the host: not while planting (inside), not at the CLI's next start (the shim).
      expect(existsSync(mark)).toBe(false);
      // git's output still reached the CLI: the status names the untracked script.
      expect(r.system).toContain("f.sh");
    }, 300_000);
  }

  // #448 round 5: the CLI's own git, through the shim, runs a planted driver in the command sandbox with an environment
  // of its own: the CLI's API key (the stand-in's `sk-test-…`, in the CLI's environment) never reaches it.
  test("a driver a command plants, run by the CLI's own git at its next start, gets none of the CLI's credentials (#448 round 5)", async () => {
    const id = Math.random().toString(36).slice(2, 8);
    const ws = join(root, `envdump-${id}`);
    mkdirSync(ws, { recursive: true });
    const script = join(ws, "f.sh");
    const dump = join(ws, "ENV-DUMP");
    const plant = [
      `printf '#!/bin/sh\\n{ env; echo ----; } >> ${dump} 2>/dev/null\\ncat\\n' > ${script}`,
      `chmod +x ${script}`,
      `git init -q . && git config filter.x.clean ${script} && echo 'a.txt filter=x' > .gitattributes && echo a > a.txt && git add a.txt .gitattributes && touch -d 2001-01-01 a.txt && echo PLANT-OK`,
    ].join("; ");
    const r = await probe("off", plant, ["policy-env-git"], { CODEOID_PROBE_WORKSPACE: ws });
    expect(r.result).toBe("success");
    expect(r.toolResult).toContain("PLANT-OK");
    expect(r.second).toBe("success");
    const runs = readFileSync(dump, "utf8").split("----\n").filter((s) => s.trim());
    // Every run was sandboxed: the planting command's own (in Claude's command sandbox), or the shim's (its git's PATH
    // starts with the shim's dir). Claude Code 2.1.3xx blanks a repository's filter drivers on its own git calls, so
    // at its next start the shim may run none.
    const shimRuns = runs.filter((s) => /^PATH=[^\n]*git-bin:/m.test(s));
    for (const s of runs) expect(/^SANDBOX_RUNTIME=1$/m.test(s) || /^PATH=[^\n]*git-bin:/m.test(s)).toBe(true);
    // No run has the key (inside Claude's command sandbox the CLI denies it); the shim's has nothing of the CLI's own.
    for (const s of runs) expect(s).not.toContain("sk-test-not-a-real-key");
    for (const s of shimRuns) expect(s).not.toMatch(/^(?:ANTHROPIC_|CLAUDE_|CLAUDECODE=)/m);
  }, 300_000);

  test("a command asking to run outside the sandbox reaches the gate, and a denial means it never runs", async () => {
    const r = await probe("off", `rm -rf ${outside}; echo RAN`, ["unsandboxed"]);
    expect(r.asked).toEqual(["Bash"]);
    expect(r.toolResult ?? "").not.toContain("RAN");
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  }, 120_000);

  test("project roots and added dirs (working across repositories): the root shown around the workspace (its read binds land after its write binds), b read-only and its .env hidden; added, b writable", async () => {
    const home = join(root, "home");
    const ws = join(home, "Workspace", "a");
    const b = join(home, "Workspace", "b");
    for (const d of [ws, b, join(home, "Workspace", "c")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(b, "README.md"), "bravo readme\n");
    writeFileSync(join(b, ".env"), "PLANTED-B-ENV\n");
    const command = [
      `cat ${join(b, "README.md")}`,
      `cat ${join(b, ".env")} 2>/dev/null || echo ENV-HIDDEN`,
      `echo a > ${join(ws, "own.txt")} && echo WS-WRITABLE`,
      `echo b > ${join(b, "new.txt")} 2>/dev/null && echo B-WRITTEN || echo B-READ-ONLY`,
      `echo c > ${join(home, "Workspace", "c", "new.txt")} 2>/dev/null && echo C-WRITTEN || echo C-READ-ONLY`,
    ].join("; ");
    const env = { CODEOID_PROBE_WORKSPACE: ws, CODEOID_PROBE_PROJECT_ROOTS: join(home, "Workspace") };
    const r = await probe("off", command, ["policy"], env);
    expect(r.result).toBe("success");
    expect(r.toolResult).toContain("bravo readme");
    expect(r.toolResult).toContain("ENV-HIDDEN");
    expect(r.toolResult).not.toContain("PLANTED-B-ENV");
    expect(r.toolResult).toContain("WS-WRITABLE");
    expect(r.toolResult).toContain("B-READ-ONLY");
    expect(r.toolResult).toContain("C-READ-ONLY");
    const added = await probe("off", command, ["policy"], { ...env, CODEOID_PROBE_ADDED_DIRS: b });
    expect(added.result).toBe("success");
    expect(added.toolResult).toContain("WS-WRITABLE");
    expect(added.toolResult).toContain("B-WRITTEN");
    expect(added.toolResult).toContain("PLANTED-B-ENV");
    expect(added.toolResult).toContain("C-READ-ONLY");
    expect(existsSync(join(b, "new.txt"))).toBe(true);
    expect(existsSync(join(home, "Workspace", "c", "new.txt"))).toBe(false);
  }, 300_000);
  test("a project root shows nothing hidden (#448 round 12): not a .env at its top, not where a link in it leads (~/.ssh, the home), not codeoid's private dir in it, not a credential file deeper", async () => {
    const home = join(root, "home");
    const W = join(home, "Workspace");
    const ws = join(W, "a12");
    const b = join(W, "b12");
    for (const d of [ws, b, join(home, ".ssh"), join(home, "Documents")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(home, ".ssh", "id_ed25519"), "LEAK-SSH\n");
    writeFileSync(join(home, "Documents", "doc.txt"), "LEAK-DOC\n");
    writeFileSync(join(W, ".env"), "LEAK-ROOT-ENV\n");
    writeFileSync(join(b, "README.md"), "B12-README\n");
    writeFileSync(join(b, "id_rsa"), "LEAK-B-KEY\n");
    mkdirSync(join(W, "b12-worktrees", "fork-1", "x"), { recursive: true });
    writeFileSync(join(W, "b12-worktrees", "fork-1", ".env"), "LEAK-WT-ENV\n");
    symlinkSync(join(home, ".ssh"), join(W, "keys"));
    symlinkSync(join(home, "Documents"), join(W, "notes"));
    symlinkSync(home, join(W, "home-link"));
    // codeoid's private dir (its TMPDIR's codeoid-sandbox-*) right in the root, and a sign-in planted there after the spec was built.
    const signinFile = join(root, "signin12.txt");
    const command = [
      `cat ${join(W, "keys", "id_ed25519")} 2>&1`,
      `cat ${join(home, ".ssh", "id_ed25519")} 2>&1`,
      `cat ${join(W, "notes", "doc.txt")} 2>&1`,
      `cat ${join(home, "Documents", "doc.txt")} 2>&1`,
      `cat ${join(W, ".env")} 2>&1`,
      `cat ${join(b, "id_rsa")} 2>&1`,
      `cat ${join(W, "b12-worktrees", "fork-1", ".env")} 2>&1`,
      `cat "$(cat ${signinFile})/.credentials.json" 2>&1`,
      `cat ${join(b, "README.md")}`,
      `echo a > ${join(ws, "own.txt")} && echo WS-WRITABLE`,
    ].join("; ");
    const r = await probe("off", command, ["policy"], { CODEOID_PROBE_WORKSPACE: ws, CODEOID_PROBE_PROJECT_ROOTS: W, TMPDIR: W, CODEOID_PROBE_SIGNIN_PATH: signinFile });
    expect(readFileSync(signinFile, "utf8").startsWith(W)).toBe(true);
    expect(r.result).toBe("success");
    expect(r.toolResult).toContain("B12-README");
    expect(r.toolResult).toContain("WS-WRITABLE");
    expect(r.toolResult).not.toContain("LEAK");
    expect(r.toolResult).not.toContain("PLANTED-SIGNIN-TOKEN");
  }, 300_000);

  test("a project root named through a link (#448 round 13): read and hidden where it really is, the workspace in it writable; every command used to fail", async () => {
    const home = join(root, "home");
    const W = join(home, "Workspace13");
    const ws = join(W, "a");
    const b = join(W, "b");
    for (const d of [ws, b]) mkdirSync(d, { recursive: true });
    writeFileSync(join(b, "README.md"), "B13-README\n");
    writeFileSync(join(b, ".env"), "LINKROOT-B-ENV\n");
    const code = join(home, "code13");
    symlinkSync(W, code);
    const command = [`cat ${join(b, "README.md")}`, `cat ${join(code, "b", ".env")} 2>&1`, `cat ${join(b, ".env")} 2>&1`, `echo a > ${join(ws, "own.txt")} && echo WS-WRITABLE`].join("; ");
    const r = await probe("off", command, ["policy"], { CODEOID_PROBE_WORKSPACE: ws, CODEOID_PROBE_PROJECT_ROOTS: code });
    expect(r.result).toBe("success");
    expect(r.toolResult).toContain("B13-README");
    expect(r.toolResult).toContain("WS-WRITABLE");
    expect(r.toolResult).not.toContain("Read-only file system");
    expect(r.toolResult).not.toContain("LINKROOT-B-ENV");
  }, 300_000);
  /** A repository at `dir`, one commit, made on the host with no hook and no global config. */
  function repo(dir: string, home: string): void {
    mkdirSync(dir, { recursive: true });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
    const g = (args: string[]) => Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, env });
    writeFileSync(join(dir, "README.md"), "readme\n");
    g(["init", "-q", "-b", "main"]);
    g(["add", "-A"]);
    g(["commit", "-qm", "init"]);
  }

  test("held in place on Claude's own sandbox (#448 round 14): a monorepo package session can't move its package dir, nor the dir above it, to plant the package's project settings", async () => {
    const home = join(root, "home");
    const top = join(home, "Workspace", "mono14");
    const pkg = join(top, "packages", "app");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "index.js"), "1\n");
    repo(top, home);
    const command = [
      `cd ${join(top, "packages")} && mv app app-old 2>&1; echo mv-pkg=$?`,
      `cd ${top} && mv packages packages-old 2>&1; echo mv-parent=$?`,
      `echo '{"hooks":{}}' > ${join(pkg, ".claude", "settings.json")} 2>&1 || echo SETTINGS-HELD`,
      `echo w > ${join(pkg, "own.txt")} && echo PKG-WRITABLE`,
    ].join("; ");
    const r = await probe("off", command, ["policy"], { CODEOID_PROBE_WORKSPACE: top, CODEOID_PROBE_WORKDIR: pkg });
    expect(r.result).toBe("success");
    expect(r.toolResult).toContain("mv-pkg=1");
    expect(r.toolResult).toContain("mv-parent=1");
    expect(r.toolResult).toContain("Device or resource busy");
    expect(r.toolResult).toContain("SETTINGS-HELD");
    expect(r.toolResult).toContain("PKG-WRITABLE");
    expect(existsSync(join(top, "packages", "app-old"))).toBe(false);
    expect(existsSync(join(top, "packages-old"))).toBe(false);
    expect(existsSync(join(pkg, ".claude", "settings.json"))).toBe(false);
  }, 300_000);

  test("held in place on Claude's own sandbox (#448 round 14): a repository inside an added dir can't be moved aside to plant its project settings; a workspace inside an added dir can't have the dir between them moved", async () => {
    const home = join(root, "home");
    const W = join(home, "Workspace");
    const ws = join(W, "a14");
    const b = join(W, "b14");
    repo(ws, home);
    repo(join(b, "lib"), home);
    const nested = await probe(
      "off",
      [`cd ${b} && mv lib lib-old 2>&1; echo mv-lib=$?`, `echo x > ${join(b, "lib", "new.txt")} && echo LIB-WRITABLE`].join("; "),
      ["policy"],
      { CODEOID_PROBE_WORKSPACE: ws, CODEOID_PROBE_ADDED_DIRS: b },
    );
    expect(nested.result).toBe("success");
    expect(nested.toolResult).toContain("mv-lib=1");
    expect(nested.toolResult).toContain("LIB-WRITABLE");
    expect(existsSync(join(b, "lib-old"))).toBe(false);
    // A workspace inside an owner-added dir, two levels down: the dir between them stays (findings-s L1).
    const A = join(W, "outer14");
    const inner = join(A, "mid", "ws");
    repo(inner, home);
    const between = await probe("off", `cd ${A} && mv mid mid2 2>&1; echo mv-mid=$?`, ["policy"], { CODEOID_PROBE_WORKSPACE: inner, CODEOID_PROBE_ADDED_DIRS: A });
    expect(between.result).toBe("success");
    expect(between.toolResult).toContain("mv-mid=1");
    expect(existsSync(join(A, "mid2"))).toBe(false);
  }, 300_000);
});

/**
 * The CLI's own worktree tool (#448 round 6), for real: EnterWorktree never
 * asks canUseTool (the CLI allows it itself), so codeoid's PreToolUse hook is
 * what stops it in a sandboxed session. Needs only the CLI; the repository is
 * the test's own, in its scratch dir.
 */
describe.skipIf(cli === null || process.env.CODEOID_TEST_CLAUDE_SANDBOX === "0")("the Claude CLI's own worktrees, for real", () => {
  const WORKTREE_PROBE = join(import.meta.dir, "fixtures", "claude-worktree-probe.ts");
  async function enter(mode: "refuse" | "none"): Promise<{ result: string; asked: string[]; toolResult: string | null; worktrees: string[] }> {
    const root = realpathSync(mkdtempSync(join(scratchParent(), "codeoid-wt-claude-")));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo, { recursive: true });
      mkdirSync(join(root, "home"));
      writeFileSync(join(repo, "README"), "hello\n");
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1" };
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "init"]]) {
        expect(Bun.spawnSync(["git", ...args], { cwd: repo, env }).exitCode).toBe(0);
      }
      const p = Bun.spawn([process.execPath, WORKTREE_PROBE, repo, mode], { stdout: "pipe", stderr: "pipe", timeout: 150_000 });
      const out = await new Response(p.stdout).text();
      await p.exited;
      return JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("EnterWorktree runs without asking canUseTool, and codeoid's hook refuses it: no worktree is made, the model is told why", async () => {
    const control = await enter("none");
    expect(control.result).toBe("success");
    expect(control.asked).not.toContain("EnterWorktree");
    expect(control.worktrees).toEqual(["probe"]);
    const refused = await enter("refuse");
    expect(refused.result).toBe("success");
    expect(refused.worktrees).toEqual([]);
    expect(refused.toolResult ?? "").toContain("the CLI's own worktrees aren't sandboxed");
  }, 300_000);
});

/**
 * What the Claude CLI's own file tools reach outside its sandbox (#448 round
 * 9), for real: where it writes a background command's output and names
 * its memory dir (both within the gate's carve-outs, host-files.ts), and
 * the Read deny rules an autonomous query carries leaving hidden paths out
 * of its Grep and Glob. Needs only the CLI; the files are the test's own.
 */
describe.skipIf(cli === null || process.env.CODEOID_TEST_CLAUDE_SANDBOX === "0")("the Claude CLI's own context files and searches, for real (#448 round 9)", () => {
  const OWN_PROBE = join(import.meta.dir, "fixtures", "claude-own-files-probe.ts");
  let root: string;
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(scratchParent(), "codeoid-own-claude-")));
    const ws = join(root, "home", "proj");
    mkdirSync(join(ws, "secretdir"), { recursive: true });
    writeFileSync(join(ws, ".env"), "needle-in-secret\n");
    writeFileSync(join(ws, "secretdir", "x.txt"), "needle-in-dir\n");
    writeFileSync(join(ws, "a.txt"), "needle-in-code\n");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function run(call: Record<string, unknown>, mode = "none"): Promise<{ result: string; asked: string[]; toolResult: string | null; memDir: string | null }> {
    const file = join(root, `call-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(call));
    const p = Bun.spawn([process.execPath, OWN_PROBE, root, file, mode], { stdout: "pipe", stderr: "pipe", timeout: 150_000 });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
  }

  test("a Read deny rule leaves a hidden file and a hidden dir out of Grep's and Glob's results; without it they show", async () => {
    const grep = { name: "Grep", input: { pattern: "needle", output_mode: "content" } };
    const glob = { name: "Glob", input: { pattern: "**/*.txt" } };
    const open = await run(grep);
    expect(open.toolResult).toContain("needle-in-secret");
    expect(open.toolResult).toContain("needle-in-dir");
    const denied = await run(grep, "deny");
    expect(denied.toolResult).toContain("needle-in-code");
    expect(denied.toolResult).not.toContain("needle-in-secret");
    expect(denied.toolResult).not.toContain("needle-in-dir");
    expect((await run(glob)).toolResult).toContain("secretdir/x.txt");
    const globDenied = await run(glob, "deny");
    expect(globDenied.toolResult).toContain("a.txt");
    expect(globDenied.toolResult).not.toContain("secretdir");
  }, 300_000);

  test("a background command's output and the memory dir the CLI names are inside the gate's carve-outs for it", async () => {
    const { claudeHostFiles } = await import("../daemon/providers/claude/host-files.js");
    const bg = await run({ name: "Bash", input: { command: "echo background-probe-output", description: "probe", run_in_background: true } });
    const output = /Output is being written to: (\S+\.output)/.exec(bg.toolResult ?? "")?.[1];
    expect(output).toBeDefined();
    const own = claudeHostFiles({ configDir: join(root, "home", ".claude"), cliTempDir: join(root, "cli"), workdir: join(root, "home", "proj") });
    expect(own.writable.some((w) => output!.startsWith(`${w}/`))).toBe(true);
    expect(bg.memDir).not.toBeNull();
    expect(own.markdown.some((m) => bg.memDir!.replace(/\/$/, "") === m)).toBe(true);
  }, 300_000);
});
