/**
 * Real backends against aimock (docs/release-gate.md, tier 2): each backend's
 * own harness (the Claude Code CLI, Codex) runs inside a real daemon and talks
 * to a local aimock server instead of its vendor's API. No credentials, no
 * spend, deterministic. Each test starts its own aimock, so tests can run in
 * parallel.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LLMock } from "@copilotkit/aimock";
import type { TestInfo } from "@playwright/test";
import { Codeoid, test as base } from "./harness";

/** One backend: how it's pointed at aimock, and how its model would write a file. */
export interface AimockBackend {
  id: string;
  /** Why it can't run here (its CLI isn't installed), or null. */
  missing(): string | null;
  /** Environment for the daemon. */
  env(url: string): Record<string, string>;
  /** Its own config under the test's home, if it reads one. */
  home?(home: string, url: string): void;
  /** The API path its requests go to. */
  wirePath: RegExp;
  /** The tool call its model makes to write `content` to `path`. */
  writeFile(path: string, content: string, workdir: string): { name: string; arguments: string };
}

const onPath = (bin: string): boolean => (process.env.PATH ?? "").split(":").some((d) => d && existsSync(join(d, bin)));

export const BACKENDS: AimockBackend[] = [
  {
    id: "claude",
    missing: () => null, // the Agent SDK bundles its CLI
    env: (url) => ({ ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "aimock-not-a-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" }),
    wirePath: /^\/v1\/messages/,
    writeFile: (path, content) => ({ name: "Write", arguments: JSON.stringify({ file_path: path, content }) }),
  },
  {
    id: "codex",
    missing: () => (onPath("codex") ? null : "the codex CLI isn't on PATH"),
    env: () => ({ OPENAI_API_KEY: "aimock-not-a-key" }),
    // Codex reads its model provider from ~/.codex/config.toml.
    home: (home, url) => {
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(
        join(home, ".codex", "config.toml"),
        [
          'model = "gpt-5.5"',
          'model_provider = "aimock"',
          "[model_providers.aimock]",
          'name = "aimock"',
          `base_url = "${url}/v1"`,
          'wire_api = "responses"',
          'env_key = "OPENAI_API_KEY"',
          "",
        ].join("\n"),
      );
    },
    wirePath: /^\/v1\/responses/,
    writeFile: (path, content, workdir) => ({ name: "exec_command", arguments: JSON.stringify({ cmd: `printf '%s' '${content}' > '${path}'`, workdir }) }),
  },
];

/** A fixture: what to match, what to answer, and how (e.g. `streamingProfile` for a slow reply). */
export type AimockFixture = { match: Record<string, unknown>; response: Record<string, unknown>; opts?: Record<string, unknown> };

/** Every request each running aimock answered, in full (its own journal truncates bodies over 64 KB, and Claude's are bigger). */
const seen = new WeakMap<LLMock, unknown[]>();

/** A running aimock; add a test's fixtures with `script` once their paths are known. */
export async function startAimock(): Promise<{ mock: LLMock; url: string }> {
  const mock = new LLMock({ port: 0 });
  seen.set(mock, []);
  const url = await mock.start();
  return { mock, url };
}

/** Load a test's fixtures, then a catch-all: anything a CLI asks on its own (a title, a summary) gets a short answer, never a miss. */
export function script(mock: LLMock, fixtures: AimockFixture[]): void {
  const log = seen.get(mock) ?? [];
  for (const f of [...fixtures, { match: {}, response: { content: "ok" } }]) {
    mock.on(
      f.match as never,
      (req) => {
        log.push(req);
        return f.response as never;
      },
      ("opts" in f ? f.opts : undefined) as never,
    );
  }
}

/** The newest request (as JSON text, aimock's normalized form) that carries `text`. */
export function requestWith(mock: LLMock, text: string): string | undefined {
  return (seen.get(mock) ?? [])
    .map((r) => JSON.stringify(r))
    .filter((b) => b.includes(text))
    .at(-1);
}

/** What each test started, stopped in its afterEach (`stopAimockDaemons`). */
type Started = { mock: LLMock; codeoid: Codeoid | null; creating: Promise<Codeoid | null> };
const running = new Map<string, Started[]>();

/**
 * Run `body` against a daemon whose backends talk to a fresh aimock. Stopping them is
 * `stopAimockDaemons`'s, in the spec's afterEach: Playwright runs that even after a test
 * timeout, which never interrupts the body, so a try/finally here would leave the daemon
 * running and attach no log.
 */
export async function withAimockDaemon(
  testInfo: TestInfo,
  opts: (url: string) => Parameters<typeof Codeoid.create>[1],
  body: (ctx: { mock: LLMock; url: string; codeoid: Codeoid }) => Promise<void>,
): Promise<void> {
  const { mock, url } = await startAimock();
  // Registered while still starting: a timeout mid-start must not leave the daemon running.
  const creating = Codeoid.create([], opts(url));
  const entry: Started = { mock, codeoid: null, creating: creating.catch(() => null) };
  running.set(testInfo.testId, [...(running.get(testInfo.testId) ?? []), entry]);
  entry.codeoid = await creating;
  await body({ mock, url, codeoid: entry.codeoid });
}

/**
 * For the spec's afterEach: attach each daemon's log when the test didn't pass (its final
 * status is known here), then stop every daemon and aimock it started, whatever failed. A
 * cleanup error never hides the test's own: it is reported after it.
 */
export async function stopAimockDaemons(testInfo: TestInfo): Promise<void> {
  const entries = running.get(testInfo.testId) ?? [];
  running.delete(testInfo.testId);
  const errors: unknown[] = [];
  for (const { mock, creating } of entries) {
    // A daemon still starting when the test ended is waited for (start() gives up within 30 s), then stopped.
    const codeoid = await creating;
    if (codeoid && testInfo.status !== testInfo.expectedStatus) {
      await testInfo.attach("daemon.log", { body: codeoid.log, contentType: "text/plain" }).catch((e: unknown) => errors.push(e));
    }
    await codeoid?.dispose().catch((e: unknown) => errors.push(e));
    await mock.stop().catch((e: unknown) => errors.push(e));
  }
  if (errors.length > 0) throw new AggregateError(errors, "stopping the test's daemon or aimock failed");
}

/** The newest request that carries `text`, parsed; fails naming the text when none did. */
export function requestCarrying(mock: LLMock, text: string): { model?: string } & Record<string, unknown> {
  const found = requestWith(mock, text);
  if (found === undefined) throw new Error(`no request to aimock carried "${text}"`);
  return JSON.parse(found);
}

/**
 * The e2e `test`, with what `withAimockDaemon` starts stopped after every test (an automatic
 * fixture: it runs after a timeout too, and a spec can't forget it).
 */
export const test = base.extend<{ aimockCleanup: undefined }>({
  aimockCleanup: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this destructuring; it has none.
    async ({}, use, testInfo) => {
      await use(undefined);
      await stopAimockDaemons(testInfo);
    },
    { auto: true },
  ],
});
