/**
 * OAuth MCP servers on Claude (#390).
 *
 * The Claude CLI mounts MCP servers with its own client, and a header fixed at
 * start can't follow a token that expires and refreshes — so a server codeoid
 * signs in to can't be handed to the CLI by URL. Instead each one is mounted
 * as an in-process server, under the server's own name (so tools stay
 * `mcp__<server>__<tool>`), whose list and call go to the daemon-owned client
 * (`McpHub`) as the session's tenant. codeoid holds and refreshes the token;
 * the CLI never sees it, and nothing listens on a port.
 *
 * Tool schemas pass through as the server states them: the handlers are set on
 * the protocol server directly rather than through zod tool definitions.
 */

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpCallScope, McpHub } from "../../mcp/hub.js";
import type { McpServerView } from "../../mcp/registry.js";
import { isOAuthServer, type McpServerSpec } from "../../mcp/types.js";

/** One OAuth server as an in-process server forwarding to the hub. */
export function oauthBridgeServer(spec: McpServerSpec, hub: McpHub, scope: McpCallScope): McpSdkServerConfigWithInstance {
  const server = new McpServer({ name: spec.name, version: "1.0.0" }, { capabilities: { tools: {} } });
  // A failure is an error, not an empty list: the CLI then reports the server
  // failed (with why — "needs sign-in", a revoked token), instead of connected
  // with no tools.
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await hub.listToolsOrThrow(spec, scope)).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: { ...t.inputSchema, type: "object" } as { type: "object"; [k: string]: unknown },
    })),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await hub.callTool(spec, req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, scope);
    // Its images too, as the server sent them (the hub dropped them if its secret scrub changed the text).
    const images = (r.images ?? []).map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mediaType ?? "image/png" }));
    // Withheld ones are said, as the relay says them (scrubRelayed).
    const withheld = r.images?.length === 0 && (r.imagesSeen ?? 0) > 0 ? r.imagesSeen! : 0;
    const note = withheld > 0 ? [{ type: "text" as const, text: `[${withheld} ${withheld === 1 ? "image" : "images"} withheld: the result held a secret]` }] : [];
    return { content: [{ type: "text" as const, text: r.text }, ...images, ...note], isError: r.isError };
  });
  return { type: "sdk", name: spec.name, instance: server };
}

/**
 * What a Claude session gets of the registry's OAuth servers: an in-process
 * mount for each one the tenant has signed in to, and every one's URL — the
 * CLI must not ALSO connect its own copy of a server codeoid now owns (from
 * `~/.claude.json` or a `.mcp.json`), which would keep its own sign-in prompt
 * alive beside codeoid's working one. A same-name mount alone doesn't stop
 * that: the CLI still dials its copy. Denying the URL does.
 */
export function oauthServersForClaude(
  registry: McpServerView | undefined,
  hub: McpHub | undefined,
  scope: McpCallScope,
): {
  mounts: () => Record<string, McpSdkServerConfigWithInstance>;
  deniedUrls: string[];
  /** What the query is built with — the servers, their URLs and allowlists,
   *  and which are signed in with which sign-in. Any change rebuilds it. */
  fingerprint: string;
  /** Workstream isolation (G1): the query runs with a strict MCP config. */
  strict: boolean;
} {
  const specs = (registry?.oauthFor("claude") ?? []).filter((s) => s.transport.kind === "http");
  const deniedUrls = specs.map((s) => (s.transport.kind === "http" ? s.transport.url : ""));
  const signedIn = hub ? specs.filter((s) => hub.signedIn(s, scope.tenant)) : [];
  // The sign-in, not just whether there is one: signed out and back in (after
  // a revoked token) between two turns must still get a fresh connection.
  const stamps = signedIn.map((s) => [s.name, hub?.credentialStamp(s, scope.tenant) ?? ""]);
  // Under workstream isolation every other HTTP server the session may reach
  // is a bridge too, credentialed or not: the CLI, running with a strict MCP
  // config, holds no address or secret of its own (G1). A stdio server stays
  // the CLI's to run — inside the session's sandbox, as before — when it needs
  // no secret (the provider mounts those natively); one that does is withheld.
  const strict = registry?.isolated === true;
  const bridged = strict && hub ? (registry?.forBackend("claude") ?? []).filter((s) => !s.builtin && !isOAuthServer(s) && s.transport.kind === "http") : [];
  return {
    // Built only for a query being constructed, not on every turn's check.
    mounts: () =>
      Object.fromEntries([...signedIn, ...bridged].map((s) => [s.name, oauthBridgeServer(s, hub!, scope)])),
    deniedUrls,
    fingerprint: JSON.stringify([
      specs.map((s, i) => [s.name, deniedUrls[i], s.toolAllowlist ?? null]),
      stamps,
      strict,
      // The address too: an edited URL must rebuild the query, not keep dialing the old one.
      bridged.map((s) => [s.name, s.variant ?? "", s.toolAllowlist ?? null, s.transport.kind === "http" ? s.transport.url : ""]),
    ]),
    strict,
  };
}
