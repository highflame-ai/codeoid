import { BACKENDS, requestCarrying, script, stopAimockDaemons, withAimockDaemon } from "../aimock";
import { expect, focusSession, messages, openUi, send, test, waitIdle } from "../harness";

// Release gate tier 2 (docs/release-gate.md), more journeys: each backend's real
// CLI in a real daemon, its model played by aimock.
// A model each backend would never pick on its own: not its default (Claude's is
// claude-opus-5-5; Codex's is the `model` in its test config.toml, gpt-5.5).
const MODEL: Record<string, string> = { claude: "claude-sonnet-5", codex: "gpt-5.4" };
// biome-ignore lint/correctness/noEmptyPattern: Playwright reads a hook's fixtures from this destructuring; it needs none.
test.afterEach(async ({}, testInfo) => stopAimockDaemons(testInfo));

const required = (id: string) => (process.env.CODEOID_E2E_REQUIRE_BACKENDS ?? "").split(",").includes(id);

for (const backend of BACKENDS) {
  test(`${backend.id} against aimock: the chosen model reaches the provider, usage is counted, and an interrupt mid-reply stops it and leaves the session usable`, async ({ page }, testInfo) => {
    const missing = backend.missing();
    if (missing && required(backend.id)) throw new Error(`${backend.id} is required here, but ${missing}`);
    test.skip(missing !== null, missing ?? "");
    test.setTimeout(180_000);
    await withAimockDaemon(
      testInfo,
      (url) => ({ provider: backend.id, env: backend.env(url), home: (home) => backend.home?.(home, url) }),
      async ({ mock, codeoid }) => {
        script(mock, [
          { match: { userMessage: "count this" }, response: { content: "Counted.", usage: { input_tokens: 120_000, output_tokens: 40_000, prompt_tokens: 120_000, completion_tokens: 40_000 } } },
          // ~2000 characters at aimock's 20 a chunk, 5 chunks a second: ~20 s if nobody stops it.
          { match: { userMessage: "tell a long story" }, response: { content: `Once upon a time ${"and then ".repeat(200)}the end.` }, opts: { streamingProfile: { ttft: 50, tps: 5 } } },
          { match: { userMessage: "still there?" }, response: { content: "Still here." } },
        ]);
        const model = MODEL[backend.id] as string;
        await codeoid.cliOk("new", "turns", codeoid.workdir, "--provider", backend.id, "--model", model);
        await openUi(page, codeoid);
        await focusSession(page, "turns");

        // 1. The model chosen at create is the one the provider is asked for.
        await send(page, "count this");
        await expect(messages(page).filter({ hasText: "Counted." })).toHaveCount(1);
        await waitIdle(page);
        expect(requestCarrying(mock, "count this").model).toBe(model);

        // 2. The reply's usage is counted as the provider reported it: its tokens, and a cost.
        const row = page.getByRole("listitem").filter({ has: page.getByText("turns", { exact: true }) });
        await expect(row).toContainText("120k/40k");
        await expect(row).not.toContainText(/\$0(?![.\d])/);
        await expect(row).toContainText(/\$\d/);

        // 3. Interrupted mid-reply: it stops (the provider sees the hang-up: what proves it), and the session goes on.
        await send(page, "tell a long story");
        await expect(messages(page).filter({ hasText: "Once upon a time" })).toHaveCount(1);
        await page.getByRole("button", { name: /interrupt/ }).click();
        await waitIdle(page);
        await expect.poll(() => mock.getRequests().some((r) => r.response.interrupted === true), { timeout: 15_000 }).toBe(true);
        await send(page, "still there?");
        await expect(messages(page).filter({ hasText: "Still here." })).toHaveCount(1);
        await waitIdle(page);
      },
    );
  });
}

test("a fork from Claude onto Codex hands Codex the conversation so far", async ({ page }, testInfo) => {
  const [claude, codex] = ["claude", "codex"].map((id) => BACKENDS.find((b) => b.id === id)) as [(typeof BACKENDS)[number], (typeof BACKENDS)[number]];
  for (const b of [claude, codex]) {
    const missing = b.missing();
    if (missing && required(b.id)) throw new Error(`${b.id} is required here, but ${missing}`);
    test.skip(missing !== null, missing ?? "");
  }
  test.setTimeout(180_000);
  await withAimockDaemon(
    testInfo,
    (url) => ({ provider: "claude", enable: ["codex"], env: { ...claude.env(url), ...codex.env(url) }, home: (home) => codex.home?.(home, url) }),
    async ({ mock, codeoid }) => {
      script(mock, [
        { match: { userMessage: "remember the codeword" }, response: { content: "Noted: the codeword is HELIOTROPE." } },
        { match: { userMessage: "what was the codeword" }, response: { content: "It was HELIOTROPE." } },
      ]);
      await codeoid.cliOk("new", "parent", codeoid.workdir, "--provider", "claude");
      await openUi(page, codeoid);
      await focusSession(page, "parent");
      await send(page, "remember the codeword");
      await expect(messages(page).filter({ hasText: "the codeword is HELIOTROPE" })).toHaveCount(1);
      await waitIdle(page);

      await codeoid.cliOk("fork", "parent", "--backend", "codex", "--name", "child", "--shared");
      // An open web UI doesn't hear of a session made elsewhere until it reconnects (#484): load it again.
      await page.goto("about:blank");
      await openUi(page, codeoid);
      await focusSession(page, "child");
      const before = mock.getRequests().filter((r) => r.path.startsWith("/v1/responses")).length;
      await send(page, "what was the codeword");
      await expect(messages(page).filter({ hasText: "It was HELIOTROPE." })).toHaveCount(1);
      await waitIdle(page);
      // The fork's question went to Codex (the Responses API), and Codex was handed the parent's turn.
      expect(mock.getRequests().filter((r) => r.path.startsWith("/v1/responses")).length).toBeGreaterThan(before);
      const asked = JSON.stringify(requestCarrying(mock, "what was the codeword"));
      expect(asked).toContain("remember the codeword");
      expect(asked).toContain("the codeword is HELIOTROPE");
      // Nothing went anywhere but the two backends' own APIs.
      const paths = mock.getRequests().map((r) => r.path);
      expect(paths.filter((p) => !/^\/v1\/(messages|responses|models)/.test(p))).toEqual([]);
    },
  );
});
