/**
 * Schema tests — the runtime-validation contract for the inbound surface.
 *
 * Guards three properties:
 *   1. COVERAGE — every ClientMessage variant has a schema (compile-time
 *      assertion on the discriminant literals, both directions).
 *   2. FIDELITY — a valid sample of every variant round-trips unchanged.
 *   3. FORWARD-COMPAT — unknown FIELDS are stripped (never rejected);
 *      unknown message TYPES are rejected; documented LIMITS are enforced.
 */

import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import type { ClientMessage } from "./types.js";
import { LIMITS } from "./types.js";
import {
  attachmentSchema,
  authMsgSchema,
  type clientMessageSchema,
  parseAuthMsg,
  parseClientMessage,
} from "./schemas.js";

// ── 1. Compile-time coverage: schema discriminants ⇔ ClientMessage types ─────

type SchemaTypes = z.infer<typeof clientMessageSchema>["type"];
type ClientTypes = ClientMessage["type"];
type MutualCover = [SchemaTypes] extends [ClientTypes]
  ? [ClientTypes] extends [SchemaTypes]
    ? true
    : never
  : never;

test("every ClientMessage variant has a schema and vice versa (compile-time)", () => {
  // This const fails to TYPECHECK when a variant is missing on either side —
  // the runtime assertion is just so the check lives in a visible test.
  const covered: MutualCover = true;
  expect(covered).toBe(true);
});

test("endpoint overrides can be explicitly removed without stripping nulls", () => {
  const message: ClientMessage = { type: "endpoints.set", id: "clear", name: "box", baseUrl: "http://localhost:8000/v1", defaultModel: null, contextWindow: null };
  expect(parseClientMessage(message)).toEqual({ ok: true, value: message });
});

// ── 2. Fidelity: one valid sample per variant, keyed so adding a variant
//      without a sample is a compile error ─────────────────────────────────────

const samples: { [T in ClientTypes]: Extract<ClientMessage, { type: T }> } = {
  ping: { type: "ping", id: "r1" },
  "session.create": {
    type: "session.create",
    id: "r2",
    name: "demo",
    workdir: "/tmp/w",
    providerId: "pi",
    model: "some-model",
  },
  "session.list": { type: "session.list", id: "r3" },
  "session.attach": { type: "session.attach", id: "r4", sessionId: "s1" },
  "session.detach": { type: "session.detach", id: "r5", sessionId: "s1" },
  "session.send": {
    type: "session.send",
    id: "r6",
    sessionId: "s1",
    text: "hello",
    attachments: [{ path: "notes.md" }, { path: "img.png", mimeType: "image/png", data: "aGk=" }],
    priority: "next",
  },
  "session.interrupt": { type: "session.interrupt", id: "r7", sessionId: "s1" },
  "session.approve": {
    type: "session.approve",
    id: "r8",
    sessionId: "s1",
    approvalId: "a1",
    approved: true,
    updatedInput: { answers: { "Which?": "B" } },
  },
  "session.ui_response": {
    type: "session.ui_response",
    id: "r25",
    sessionId: "s1",
    requestId: "u1",
    value: "Allow",
  },
  "session.part_action": {
    type: "session.part_action",
    id: "r26",
    sessionId: "s1",
    messageId: "m1",
    action: "retry-build",
    data: { target: "web" },
  },
  "session.commands": { type: "session.commands", id: "r27", sessionId: "s1" },
  "session.destroy": { type: "session.destroy", id: "r9", sessionId: "s1" },
  "session.set_mode": { type: "session.set_mode", id: "r10", sessionId: "s1", mode: "autonomous", maxTurns: 5 },
  "session.set_sandbox": { type: "session.set_sandbox", id: "r10s", sessionId: "s1", sandbox: { provider: "bwrap", network: "allowlist", allowedHosts: ["github.com"] } },
  "session.sandbox_dir": { type: "session.sandbox_dir", id: "r10d", sessionId: "s1", action: "add", path: "/home/u/Workspace/b" },
  "session.add_reference": { type: "session.add_reference", id: "r10e", sessionId: "s1", workstream: "acme", paths: ["/w/acme-api"] },
  "session.remove_reference": { type: "session.remove_reference", id: "r10f", sessionId: "s1", workstream: "acme" },
  "session.set_workstream": { type: "session.set_workstream", id: "r10g", sessionId: "s1", workstream: "acme" },
  "sandbox.providers": { type: "sandbox.providers", id: "r10p" },
  "sandbox.git_connect": { type: "sandbox.git_connect", id: "gc", action: "connect", path: "/w/repo", remote: "origin" },
  "session.pin": { type: "session.pin", id: "r11", sessionId: "s1", path: "SPEC.md" },
  "session.unpin": { type: "session.unpin", id: "r12", sessionId: "s1", path: "SPEC.md" },
  "session.rotate": { type: "session.rotate", id: "r13", sessionId: "s1" },
  "session.search": { type: "session.search", id: "r14", query: "auth bug", scope: "all", limit: 5 },
  "session.set_model": { type: "session.set_model", id: "r15", sessionId: "s1", model: "opus", fallbackModel: null },
  "session.set_effort": { type: "session.set_effort", id: "r15e", sessionId: "s1", effort: "high" },
  "session.mcp_reconnect": { type: "session.mcp_reconnect", id: "r28m", sessionId: "s1", server: "slack" },
  "session.mcp_refresh": { type: "session.mcp_refresh", id: "r28r", sessionId: "s1" },
  "mcp.approve.preview": { type: "mcp.approve.preview", id: "r28p", sessionId: "s1", server: "db" },
  "mcp.approve": { type: "mcp.approve", id: "r28a", sessionId: "s1", server: "db", path: "/w/.mcp.json", fingerprint: "0123456789abcdef0123456789abcdef" },
  "session.set_provider": {
    type: "session.set_provider",
    id: "r28",
    sessionId: "s1",
    providerId: "pi",
  },
  "session.fork": { type: "session.fork", id: "r16f", sessionId: "s1", name: "branch", providerId: "codex" },
  "scrollback.page": { type: "scrollback.page", id: "r16g", sessionId: "s1", beforeMessageId: "m-oldest", maxBytes: 65536 },
  "session.rename": { type: "session.rename", id: "r16", sessionId: "s1", name: "renamed" },
  "fs.list": { type: "fs.list", id: "r17", sessionId: "s1", path: "src" },
  "fs.read": { type: "fs.read", id: "r18", sessionId: "s1", path: "src/a.ts", maxBytes: 1024 },
  "fs.browse_dir": { type: "fs.browse_dir", id: "r19", path: "/home" },
  "claude.config": { type: "claude.config", id: "r20", sessionId: "s1" },
  "blackboard.index": { type: "blackboard.index", id: "r60", sessionId: "s1" },
  "collaboration.panels": { type: "collaboration.panels", id: "r62", sessionId: "s1" },
  "blackboard.read": {
    type: "blackboard.read",
    id: "r61",
    sessionId: "s1",
    kind: "findings",
    slot: "review#2",
    version: 3,
  },
  "models.list": { type: "models.list", id: "r21", provider: "claude" },
  "session.export": { type: "session.export", id: "r22", sessionId: "s1", includeMemory: true, toFile: false },
  "session.import": {
    type: "session.import",
    id: "r23",
    source: { kind: "inline", bundle: { manifest: { v: 1 } } },
    targetWorkdir: "/tmp/w2",
    nameOverride: "imported",
  },
  "usage.daily": { type: "usage.daily", id: "r24", days: 30 },
  "backend.login.start": { type: "backend.login.start", id: "r25", backend: "claude" },
  "backend.login.submit": {
    type: "backend.login.submit",
    id: "r26",
    loginId: "11111111-2222-3333-4444-555555555555",
    code: "abc123#state",
  },
  "backend.login.wait": { type: "backend.login.wait", id: "lw1", loginId: "l1" },
  "backend.login.cancel": {
    type: "backend.login.cancel",
    id: "r27",
    loginId: "11111111-2222-3333-4444-555555555555",
  },
  "mcp.oauth.begin": { type: "mcp.oauth.begin", id: "r90", server: "notion" },
  "mcp.oauth.complete": {
    type: "mcp.oauth.complete",
    id: "r91",
    callbackUrl: "http://127.0.0.1:7400/mcp/oauth/callback?code=c&state=s",
  },
  "mcp.oauth.disconnect": { type: "mcp.oauth.disconnect", id: "r92", server: "notion" },
  "mcp.adopt": { type: "mcp.adopt", id: "r93", server: "notion", sessionId: "s1" },
  "skill.grant": { type: "skill.grant", id: "r93", workdir: "/tmp/w", command: "./probe.sh", allowed: true },
  "worktree.trust": { type: "worktree.trust", id: "wt1", dir: "/tmp/repo", recipeHash: "0123456789abcdef0123456789abcdef01234567" },
  "workstream.list": { type: "workstream.list", id: "ws1" },
  "workstream.resolve": { type: "workstream.resolve", id: "ws2", workdir: "/tmp/repo", workstream: "acme" },
  "workstream.upsert": { type: "workstream.upsert", id: "ws3", item: { id: "acme" } },
  "workstream.delete": { type: "workstream.delete", id: "ws4", workstream: "acme" },
  "workstream.settings": { type: "workstream.settings", id: "ws5", isolateGlobalServers: true, default: null },
  "credential.list": { type: "credential.list", id: "c1" },
  "credential.upsert": { type: "credential.upsert", id: "c2", item: { id: "gh", kind: "env" } },
  "credential.delete": { type: "credential.delete", id: "c3", credential: "gh" },
  "credential.set_value": { type: "credential.set_value", id: "c4", credential: "gh", value: "x" },
  "secret.list": { type: "secret.list", id: "sc1" },
  "secret.reveal": { type: "secret.reveal", id: "sc2", workstream: "acme", fingerprint: "3f9a2c1b" },
  "secret.forget": { type: "secret.forget", id: "sc3", workstream: "", fingerprint: "3f9a2c1b" },
  "approval_rules.list": { type: "approval_rules.list", id: "ar1" },
  "approval_rules.add": { type: "approval_rules.add", id: "ar2", rule: "Bash(npm test:*)", effect: "allow", scope: "repository", sessionId: "s1" },
  "approval_rules.remove": { type: "approval_rules.remove", id: "ar3", ruleId: "r1" },
  "mcp.connections.list": { type: "mcp.connections.list", id: "mc1" },
  "mcp.connections.approve": { type: "mcp.connections.approve", id: "mc2", code: "ABCD-EFGH", autonomous: true },
  "mcp.connections.permit": { type: "mcp.connections.permit", id: "mc5", connectionId: "mcpg_x", git: true, unsandboxed: false },
  "mcp.connections.deny": { type: "mcp.connections.deny", id: "mc3", code: "ABCD-EFGH" },
  "mcp.connections.revoke": { type: "mcp.connections.revoke", id: "mc4", connectionId: "mcpg_x" },
  "session.turns": { type: "session.turns", id: "r94", sessionId: "s1" },
  "session.approvals": { type: "session.approvals", id: "r94a", sessionId: "s1" },
  "claude.accounts.list": { type: "claude.accounts.list", id: "ca1" },
  "claude.accounts.set": { type: "claude.accounts.set", id: "ca2", name: "work", kind: "gateway", token: "t", baseUrl: "https://gw.example", headers: { "x-workspace": "w1" } },
  "claude.accounts.remove": { type: "claude.accounts.remove", id: "ca3", name: "work" },
  "claude.accounts.set_default": { type: "claude.accounts.set_default", id: "ca4", name: "work" },
  "providers.list": { type: "providers.list", id: "pl1" },
  "endpoints.list": { type: "endpoints.list", id: "ep1" },
  "endpoints.set": {
    type: "endpoints.set",
    id: "ep2",
    name: "vllm",
    baseUrl: "http://gpu-box:8000/v1",
    apiKey: null,
    models: [{ id: "qwen3-coder", contextWindow: 131072 }],
    mcpServers: ["github"],
  },
  "endpoints.remove": { type: "endpoints.remove", id: "ep3", name: "vllm" },
  "endpoints.test": { type: "endpoints.test", id: "ep4", name: "vllm", baseUrl: "http://gpu-box:8001/v1" },
  "session.set_claude_account": { type: "session.set_claude_account", id: "ca5", sessionId: "s1", account: null },
  "accounts.list": { type: "accounts.list", id: "ac1", backend: "codex" },
  "accounts.set": { type: "accounts.set", id: "ac2", backend: "pi", name: "team", kind: "api-keys", env: { OPENROUTER_API_KEY: "k" }, replace: true },
  "accounts.remove": { type: "accounts.remove", id: "ac3", backend: "codex", name: "work" },
  "accounts.set_default": { type: "accounts.set_default", id: "ac4", backend: "oai:qwen", name: "team" },
  "session.set_account": { type: "session.set_account", id: "ac5", sessionId: "s1", account: "work", backend: "codex" },
  "session.compare": { type: "session.compare", id: "r96", sessionId: "s1", prompt: "go", targets: [{ providerId: "claude" }, { providerId: "codex", model: "gpt-5" }] },
  "compare.get": { type: "compare.get", id: "r97", compareId: "c1" },
  "compare.list": { type: "compare.list", id: "r98", sessionId: "s1" },
  "compare.keep": { type: "compare.keep", id: "r99", compareId: "c1", sessionId: "s2", discardOthers: true },
  "routine.create": {
    type: "routine.create",
    id: "rt1",
    spec: { name: "nightly", prompt: "triage", workdir: "/repo", schedule: { kind: "cron", expr: "0 9 * * *", timezone: "UTC" }, check: { command: "gh pr list" }, maxCostUsd: 1.5 },
  },
  "routine.update": { type: "routine.update", id: "rt2", routine: "nightly", spec: { check: null, maxMinutes: 30 }, enabled: false },
  "routine.delete": { type: "routine.delete", id: "rt3", routine: "nightly" },
  "routine.list": { type: "routine.list", id: "rt4" },
  "routine.get": { type: "routine.get", id: "rt5", routine: "nightly", runs: 5 },
  "evidence.get": { type: "evidence.get", id: "ev1", evidenceId: "ev_123" },
  "loop.start": {
    type: "loop.start",
    id: "lp1",
    objective: "fix the checkout test",
    workdir: "/tmp/repo",
    checks: [{ id: "test", command: "bun test", timeoutSec: 600, expectTests: true }],
    limits: { attempts: 3 },
  },
  "loop.list": { type: "loop.list", id: "lp2", limit: 10 },
  "loop.get": { type: "loop.get", id: "lp3", runId: "loop_1", events: true },
  "loop.cancel": { type: "loop.cancel", id: "lp4", runId: "loop_1" },
  "loop.pause": { type: "loop.pause", id: "lp5", runId: "loop_1" },
  "loop.resume": { type: "loop.resume", id: "lp6", runId: "loop_1" },
  "loop.steer": { type: "loop.steer", id: "lp7", runId: "loop_1", text: "keep the old API" },
  "loop.watch.create": {
    type: "loop.watch.create",
    id: "lw1",
    spec: { workdir: "/tmp/repo", myPrs: true, ci: [{ ciName: "test (*)", command: "bun test", expectTests: true }, { ciName: "lint", app: "circleci-checks", command: "bun run lint" }], review: { enabled: true, allow: ["octocat"] }, trust: ["hubot"] },
  },
  "loop.watch.list": { type: "loop.watch.list", id: "lw2" },
  "loop.watch.get": { type: "loop.watch.get", id: "lw3", watchId: "lw_1" },
  "loop.watch.update": { type: "loop.watch.update", id: "lw4", watchId: "lw_1", enabled: false, spec: { maxRunsPerHour: 2 } },
  "loop.watch.delete": { type: "loop.watch.delete", id: "lw5", watchId: "lw_1" },
  "loop.watch.poll": { type: "loop.watch.poll", id: "lw6", watchId: "lw_1" },
  "routine.run": { type: "routine.run", id: "rt6", routine: "nightly", payload: "PR #12" },
  "routine.cancel_run": { type: "routine.cancel_run", id: "rt7", runId: "run-1" },
  "routine.runs": { type: "routine.runs", id: "rt8", routine: "nightly", limit: 20, before: "2026-10-16T00:00:00.000Z" },
  "routine.token": { type: "routine.token", id: "rt9", routine: "nightly" },
  "routine.preview": { type: "routine.preview", id: "rt10", schedule: { kind: "every", seconds: 900 }, count: 3 },
  "session.rewind": { type: "session.rewind", id: "r95", sessionId: "s1", turnId: "t1", restoreFiles: true, dryRun: true },
  "settings.schema": { type: "settings.schema", id: "r29" },
  "settings.get": { type: "settings.get", id: "r30" },
  "settings.set": {
    type: "settings.set",
    id: "r31",
    patches: [
      { key: "memory.enabled", value: false },
      { key: "OPENAI_API_KEY", value: "sk-test" },
      { key: "compress.excludeCommands", value: ["git", "ls"] },
    ],
  },
  "pipeline.create": {
    type: "pipeline.create",
    id: "r32",
    name: "REQ-1",
    phases: [{ id: "impl", kind: "skill", skill: "implement", onFail: { action: "halt" } }],
    spec: "build X",
    workdir: "/tmp/repo",
  },
  "pipeline.list": { type: "pipeline.list", id: "r33" },
  "pipeline.get": { type: "pipeline.get", id: "r34", pipelineId: "p1" },
  "pipeline.advance": { type: "pipeline.advance", id: "r37", pipelineId: "p1" },
  "pipeline.answer": {
    type: "pipeline.answer",
    id: "r35",
    pipelineId: "p1",
    requestId: "exit:impl",
    approved: true,
    value: "LGTM",
  },
  "pipeline.abort": { type: "pipeline.abort", id: "r36", pipelineId: "p1" },
  "pipeline.revise": { type: "pipeline.revise", id: "r36b", pipelineId: "p1", requestId: "exit:impl", feedback: "add error handling" },
  "pipeline.pack.list": { type: "pipeline.pack.list", id: "r38" },
  "pipeline.registry.add": {
    type: "pipeline.registry.add",
    id: "r39",
    url: "git@github.com:highflame-ai/ai-factory.git",
    name: "ai-factory",
  },
  "pipeline.registry.refresh": { type: "pipeline.registry.refresh", id: "r39b", name: "ai-factory" },
  "pipeline.pack.install": { type: "pipeline.pack.install", id: "r40", packId: "aif-sdlc", trusted: false },
  "pipeline.pack.remove": { type: "pipeline.pack.remove", id: "r41", packId: "aif-sdlc" },
  "pipeline.pack.trust": { type: "pipeline.pack.trust", id: "r42", packId: "aif-sdlc", trusted: true },
  "pipeline.pack.select": { type: "pipeline.pack.select", id: "r43", packId: "aif-sdlc" },
  "push.register": { type: "push.register", id: "r44", token: "ExponentPushToken[abc]", platform: "ios" },
  "push.unregister": { type: "push.unregister", id: "r45", token: "ExponentPushToken[abc]" },
  "fleet.subscribe": { type: "fleet.subscribe", id: "r46", scope: "tenant" },
  "fleet.unsubscribe": { type: "fleet.unsubscribe", id: "r47" },
  "federation.list": { type: "federation.list", id: "r48" },
};

describe("fidelity — valid samples round-trip unchanged", () => {
  for (const [type, sample] of Object.entries(samples)) {
    test(type, () => {
      const result = parseClientMessage(sample);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value).toEqual(sample);
    });
  }
});

describe("pipeline.create — pack / role / optional phases", () => {
  test("accepts a pack reference with no phases", () => {
    const r = parseClientMessage({ type: "pipeline.create", id: "x", name: "R", pack: "aif-sdlc", workdir: "/tmp/repo" });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.type === "pipeline.create") {
      expect(r.value.pack).toBe("aif-sdlc");
      expect(r.value.phases).toBeUndefined();
    }
  });

  test("accepts a phase carrying a capability role", () => {
    const r = parseClientMessage({
      type: "pipeline.create",
      id: "x",
      name: "R",
      phases: [{ id: "impl", kind: "skill", skill: "build", role: "implementer" }],
    });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.type === "pipeline.create") expect(r.value.phases?.[0]?.role).toBe("implementer");
  });

  test("accepts create with neither phases nor pack (defaultPack resolved server-side)", () => {
    const r = parseClientMessage({ type: "pipeline.create", id: "x", name: "R" });
    expect(r.ok).toBe(true);
  });

  test("REJECTS both phases and pack (mutually exclusive)", () => {
    const r = parseClientMessage({
      type: "pipeline.create",
      id: "x",
      name: "R",
      phases: [{ id: "a", kind: "noop" }],
      pack: "aif-sdlc",
    });
    expect(r.ok).toBe(false);
  });

  test("roleBindings round-trip through validation (must not be stripped)", () => {
    const r = parseClientMessage({
      type: "pipeline.create",
      id: "x",
      name: "R",
      pack: "aif-sdlc",
      roleBindings: { adversary: { provider: "claude", model: "claude-fable-5" }, verifier: { provider: "claude" } },
    });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.type === "pipeline.create") {
      expect(r.value.roleBindings).toEqual({
        adversary: { provider: "claude", model: "claude-fable-5" },
        verifier: { provider: "claude" },
      });
    }
  });

  test("REJECTS a role binding without a provider", () => {
    const r = parseClientMessage({
      type: "pipeline.create",
      id: "x",
      name: "R",
      pack: "aif-sdlc",
      roleBindings: { adversary: { model: "claude-fable-5" } },
    });
    expect(r.ok).toBe(false);
  });

  test("REJECTS an empty-string phase provider/model (a phantom phase-pin)", () => {
    // An empty string would persist as a "phase-pin" that wins the binding
    // chain while meaning nothing — same min(1) bound roleBindings enforce.
    const emptyProvider = parseClientMessage({
      type: "pipeline.create",
      id: "x",
      name: "R",
      phases: [{ id: "a", kind: "noop", provider: "" }],
    });
    expect(emptyProvider.ok).toBe(false);
    const emptyModel = parseClientMessage({
      type: "pipeline.create",
      id: "x",
      name: "R",
      phases: [{ id: "a", kind: "noop", model: "" }],
    });
    expect(emptyModel.ok).toBe(false);
  });
});

describe("session.fork — isolation fields survive validation (must not be stripped)", () => {
  // Regression guard: these fields were absent from the schema, so the wire
  // layer stripped them and the fork handler always saw `undefined` (isolation
  // forced, bind-mode + clean-base-fork dead).
  test("isolate / workdir / baseBranch round-trip through parseClientMessage", () => {
    const r = parseClientMessage({
      type: "session.fork",
      id: "f1",
      sessionId: "s1",
      isolate: false,
      workdir: "/tmp/repo",
      baseBranch: "main",
    });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.type === "session.fork") {
      expect(r.value.isolate).toBe(false);
      expect(r.value.workdir).toBe("/tmp/repo");
      expect(r.value.baseBranch).toBe("main");
    }
  });
});

describe("session.import — inline source requires a bundle", () => {
  test("inline without bundle is rejected", () => {
    const r = parseClientMessage({
      type: "session.import",
      id: "i1",
      source: { kind: "inline" },
      targetWorkdir: "/tmp/repo",
    });
    expect(r.ok).toBe(false);
  });
  test("inline with bundle is accepted", () => {
    const r = parseClientMessage({
      type: "session.import",
      id: "i2",
      source: { kind: "inline", bundle: { any: "thing" } },
      targetWorkdir: "/tmp/repo",
    });
    expect(r.ok).toBe(true);
  });
});

// ── 3. Forward-compat + rejection behaviour ───────────────────────────────────

describe("scrollback.page — the anchor is optional", () => {
  test("no beforeMessageId = the newest page (a caller that never attached)", () => {
    const r = parseClientMessage({ type: "scrollback.page", id: "p1", sessionId: "s1" });
    expect(r.ok).toBe(true);
    if (r.ok && r.value.type === "scrollback.page") expect(r.value.beforeMessageId).toBeUndefined();
  });

  test("an empty anchor is still rejected — absent and empty are different requests", () => {
    expect(parseClientMessage({ type: "scrollback.page", id: "p2", sessionId: "s1", beforeMessageId: "" }).ok).toBe(false);
  });
});

describe("forward-compat", () => {
  test("unknown FIELDS on a known message are stripped, not rejected", () => {
    const result = parseClientMessage({
      type: "session.attach",
      id: "r1",
      sessionId: "s1",
      futureField: { anything: true },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ type: "session.attach", id: "r1", sessionId: "s1" });
      expect("futureField" in result.value).toBe(false);
    }
  });

  test("unknown message TYPES are rejected", () => {
    const result = parseClientMessage({ type: "session.teleport", id: "r1" });
    expect(result.ok).toBe(false);
  });

  test("non-object frames are rejected", () => {
    expect(parseClientMessage("hi").ok).toBe(false);
    expect(parseClientMessage(null).ok).toBe(false);
    expect(parseClientMessage(42).ok).toBe(false);
  });

  test("auth frame also strips unknown fields (future handshake additions)", () => {
    const result = parseAuthMsg({ type: "auth", token: "t", resume: { key: "k" } });
    expect(result.ok).toBe(true);
    if (result.ok) expect("resume" in result.value).toBe(false);
  });
});

describe("required fields", () => {
  test("missing id is rejected", () => {
    expect(parseClientMessage({ type: "ping" }).ok).toBe(false);
  });

  test("missing sessionId is rejected", () => {
    expect(parseClientMessage({ type: "session.attach", id: "r1" }).ok).toBe(false);
  });

  test("empty session name is rejected (create + rename)", () => {
    expect(parseClientMessage({ type: "session.create", id: "r", name: "", workdir: "/w" }).ok).toBe(false);
    expect(parseClientMessage({ type: "session.rename", id: "r", sessionId: "s", name: "" }).ok).toBe(false);
  });

  test("multiple issues are summarized with a (+N more) suffix", () => {
    const result = parseClientMessage({ type: "session.create", id: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/\(\+\d+ more\)/);
  });
});

describe("LIMITS enforcement", () => {
  test("session.send text at the cap is accepted; over the cap is rejected", () => {
    const at = { type: "session.send", id: "r", sessionId: "s", text: "x".repeat(LIMITS.SEND_TEXT_MAX) };
    const over = { type: "session.send", id: "r", sessionId: "s", text: "x".repeat(LIMITS.SEND_TEXT_MAX + 1) };
    expect(parseClientMessage(at).ok).toBe(true);
    const rejected = parseClientMessage(over);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toContain("text");
  });

  test("attachments array over ATTACHMENTS_MAX is rejected", () => {
    const attachments = Array.from({ length: LIMITS.ATTACHMENTS_MAX + 1 }, (_, i) => ({ path: `f${i}` }));
    expect(parseClientMessage({ type: "session.send", id: "r", sessionId: "s", text: "t", attachments }).ok).toBe(false);
  });

  test("oversized name / query / model are rejected", () => {
    expect(
      parseClientMessage({ type: "session.create", id: "r", name: "n".repeat(LIMITS.NAME_MAX + 1), workdir: "/w" }).ok,
    ).toBe(false);
    expect(parseClientMessage({ type: "session.search", id: "r", query: "q".repeat(LIMITS.QUERY_MAX + 1) }).ok).toBe(false);
    expect(
      parseClientMessage({ type: "session.set_model", id: "r", sessionId: "s", model: "m".repeat(LIMITS.MODEL_MAX + 1) }).ok,
    ).toBe(false);
  });

  test("numeric bounds: search limit, usage days, fs.read maxBytes, set_mode maxTurns", () => {
    expect(parseClientMessage({ type: "session.search", id: "r", query: "q", limit: 0 }).ok).toBe(false);
    expect(parseClientMessage({ type: "session.search", id: "r", query: "q", limit: 101 }).ok).toBe(false);
    expect(parseClientMessage({ type: "usage.daily", id: "r", days: 366 }).ok).toBe(false);
    expect(parseClientMessage({ type: "fs.read", id: "r", sessionId: "s", path: "p", maxBytes: 0 }).ok).toBe(false);
    expect(parseClientMessage({ type: "session.set_mode", id: "r", sessionId: "s", mode: "autonomous", maxTurns: -1 }).ok).toBe(false);
  });
});

describe("attachments", () => {
  test("content and data are mutually exclusive", () => {
    expect(attachmentSchema.safeParse({ path: "f", content: "x", data: "eA==", mimeType: "text/plain" }).success).toBe(false);
  });

  test("data requires mimeType", () => {
    expect(attachmentSchema.safeParse({ path: "f", data: "eA==" }).success).toBe(false);
    expect(attachmentSchema.safeParse({ path: "f", data: "eA==", mimeType: "text/plain" }).success).toBe(true);
  });

  test("plain path-only and content attachments are valid", () => {
    expect(attachmentSchema.safeParse({ path: "f" }).success).toBe(true);
    expect(attachmentSchema.safeParse({ path: "f", content: "inline" }).success).toBe(true);
  });
});

describe("auth handshake", () => {
  test("minimal frame (legacy client) is valid", () => {
    const result = parseAuthMsg({ type: "auth", token: "jwt" });
    expect(result.ok).toBe(true);
  });

  test("full frame with version + capabilities + client is valid", () => {
    const frame = {
      type: "auth" as const,
      token: "jwt",
      protocolVersion: 1,
      capabilities: ["parts", "replay.chunked"],
      client: "codeoid-web",
    };
    const result = parseAuthMsg(frame);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(frame);
  });

  test("missing or empty token is rejected", () => {
    expect(parseAuthMsg({ type: "auth" }).ok).toBe(false);
    expect(parseAuthMsg({ type: "auth", token: "" }).ok).toBe(false);
  });

  test("malformed capabilities are rejected", () => {
    expect(parseAuthMsg({ type: "auth", token: "t", capabilities: "parts" }).ok).toBe(false);
    expect(parseAuthMsg({ type: "auth", token: "t", capabilities: [42] }).ok).toBe(false);
  });

  test("wrong type literal is rejected", () => {
    expect(authMsgSchema.safeParse({ type: "ping", token: "t" }).success).toBe(false);
  });
});

describe("session.ui_response payload exclusivity", () => {
  test("ambiguous payloads are rejected", () => {
    // Two payload fields at once.
    expect(
      parseClientMessage({
        type: "session.ui_response",
        id: "r1",
        sessionId: "s1",
        requestId: "u1",
        value: "x",
        cancelled: true,
      }).ok,
    ).toBe(false);
    // No payload field at all.
    expect(
      parseClientMessage({
        type: "session.ui_response",
        id: "r1",
        sessionId: "s1",
        requestId: "u1",
      }).ok,
    ).toBe(false);
  });

  test("each single-field payload is accepted", () => {
    for (const payload of [{ value: "x" }, { confirmed: false }, { cancelled: true }]) {
      const result = parseClientMessage({
        type: "session.ui_response",
        id: "r1",
        sessionId: "s1",
        requestId: "u1",
        ...payload,
      });
      expect(result.ok).toBe(true);
    }
  });
});

describe("loop.watch trustHead", () => {
  test("true, or branches each pinned to a commit by its full id (never a prefix): a compare-and-set", () => {
    const update = (trustHead: unknown) => parseClientMessage({ type: "loop.watch.update", id: "u1", watchId: "lw_1", trustHead });
    expect(update(true).ok).toBe(true);
    expect(update({ main: "0123456789abcdef0123456789abcdef01234567" }).ok).toBe(true);
    expect(update({ main: "0123456789ABCDEF0123456789ABCDEF01234567", release: "f".repeat(64) }).ok).toBe(true);
    expect(update({ main: "0123456789ab" }).ok).toBe(false);
    expect(update({ main: "f".repeat(39) }).ok).toBe(false);
    expect(update({ main: "f".repeat(41) }).ok).toBe(false);
    expect(update({ main: "g".repeat(40) }).ok).toBe(false);
    expect(update({}).ok).toBe(false);
    expect(update("main").ok).toBe(false);
    const create = parseClientMessage({ type: "loop.watch.create", id: "c1", spec: { workdir: "/r", branches: ["main"], ci: [{ ciName: "t", command: "t" }] }, trustHead: { main: "0123456789abcdef0123456789abcdef01234567" } });
    expect(create.ok).toBe(true);
  });
});

describe("routine loop (a routine that starts a loop)", () => {
  const spec = (loop: unknown) => ({ name: "flaky", prompt: "Fix the flaky tests.", workdir: "/r", loop });
  const create = (loop: unknown) => parseClientMessage({ type: "routine.create", id: "c1", spec: spec(loop) });
  const update = (loop: unknown) => parseClientMessage({ type: "routine.update", id: "u1", routine: "flaky", spec: { loop } });

  test("a loop round-trips through create unchanged", () => {
    const msg = {
      type: "routine.create",
      id: "c1",
      spec: spec({
        checks: [{ id: "unit", command: "bun test", timeoutSec: 900, expectTests: true }],
        toolBudget: 40,
        limits: { attempts: 4, attemptMinutes: 15, runMinutes: 60 },
      }),
    };
    expect(parseClientMessage(msg)).toEqual({ ok: true, value: msg as ClientMessage });
  });

  test("bounds match loop.start: 1–10 checks, attempts 1–10, attemptMinutes 1–240, runMinutes 1–1440, toolBudget 1–1000", () => {
    const check = { command: "bun test" };
    expect(create({ checks: [check] }).ok).toBe(true);
    expect(create({ checks: [] }).ok).toBe(false);
    expect(create({}).ok).toBe(false);
    expect(create({ checks: Array.from({ length: 11 }, () => check) }).ok).toBe(false);
    expect(create({ checks: [{ command: "" }] }).ok).toBe(false);
    expect(create({ checks: [{ command: "x".repeat(4_001) }] }).ok).toBe(false);
    expect(create({ checks: [{ command: "a", timeoutSec: 3_601 }] }).ok).toBe(false);
    expect(create({ checks: [{ id: "x".repeat(41), command: "a" }] }).ok).toBe(false);
    expect(create({ checks: [check], limits: { attempts: 11 } }).ok).toBe(false);
    expect(create({ checks: [check], limits: { attemptMinutes: 241 } }).ok).toBe(false);
    expect(create({ checks: [check], limits: { runMinutes: 1_441 } }).ok).toBe(false);
    expect(create({ checks: [check], toolBudget: 0 }).ok).toBe(false);
    expect(create({ checks: [check], toolBudget: 1_001 }).ok).toBe(false);
  });

  test("an update may leave the checks out (merged over the current loop), or clear the loop with null", () => {
    expect(update({ limits: { attempts: 5 } }).ok).toBe(true);
    expect(update({ checks: [{ command: "bun test" }] }).ok).toBe(true);
    expect(update(null).ok).toBe(true);
    expect(update({ checks: [] }).ok).toBe(false);
    const parsed = update({ toolBudget: 30 });
    expect(parsed.ok && (parsed.value as { spec?: { loop?: unknown } }).spec?.loop).toEqual({ toolBudget: 30 });
  });
});
