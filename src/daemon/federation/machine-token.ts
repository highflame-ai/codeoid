/**
 * A satellite's machine identity at ZeroID (federation-design.md §5.1, L1):
 * an identity of its own whose key may ask for `fleet:replicate` and nothing
 * else, so the token a satellite presents to its hub can't act as a person,
 * and deactivating the identity cuts that one machine off.
 *
 * `registerMachineIdentity` makes one (`codeoid federation join`);
 * `MachineTokenSource` turns its key into the short-lived tokens the link
 * presents, and knows whose tenant the link speaks for.
 */

import { ZeroIDClient } from "@highflame/sdk";
import { SCOPES } from "../../protocol/scopes.js";
import type { FederationTenant } from "./types.js";

/** The scope string a machine token is asked with: the machine scope alone. */
export const MACHINE_TOKEN_SCOPE: string = SCOPES.FLEET_REPLICATE;

/** A token is fetched again once it has less than this left. */
const REFRESH_MARGIN_MS = 2 * 60_000;

export interface MachineTokenClaims {
  sub: string;
  accountId: string;
  projectId: string;
  /** Epoch ms. */
  expiresAt: number;
  scopes: string[];
}

/** A token's claims, read without verifying it: for a token this process just got from the issuer. */
export function readTokenClaims(token: string): MachineTokenClaims | null {
  try {
    const seg = token.split(".")[1];
    if (!seg) return null;
    const c = JSON.parse(Buffer.from(seg, "base64url").toString("utf8")) as Record<string, unknown>;
    const scopes = Array.isArray(c.scopes) ? c.scopes : typeof c.scope === "string" ? c.scope.split(/\s+/) : Array.isArray(c.scope) ? c.scope : [];
    if (typeof c.sub !== "string" || typeof c.account_id !== "string" || typeof c.project_id !== "string" || typeof c.exp !== "number") return null;
    if (!c.account_id || !c.project_id) return null;
    return {
      sub: c.sub,
      accountId: c.account_id,
      projectId: c.project_id,
      expiresAt: c.exp * 1000,
      scopes: scopes.filter((s): s is string => typeof s === "string" && s.length > 0),
    };
  } catch {
    return null;
  }
}

export class MachineTokenError extends Error {}

/** Exchange a ZeroID key for a token carrying `scope` (the `api_key` grant). */
export async function exchangeKey(zeroidUrl: string, key: string, scope: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let resp: Response;
  try {
    resp = await fetchImpl(`${zeroidUrl}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "api_key", api_key: key, scope }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new MachineTokenError(`cannot reach ZeroID at ${zeroidUrl}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!resp.ok) {
    const body = (await resp.json().catch(() => ({}))) as { error?: string; error_description?: string };
    throw new MachineTokenError(`ZeroID refused the key (${resp.status}): ${body.error_description ?? body.error ?? "unknown"}`);
  }
  const data = (await resp.json().catch(() => ({}))) as { access_token?: unknown };
  if (typeof data.access_token !== "string" || !data.access_token) throw new MachineTokenError("ZeroID returned no access_token");
  return data.access_token;
}

/**
 * The tokens a satellite link presents: fetched with the machine key, reused
 * until close to expiry, and refused here (before any hub sees them) when they
 * aren't a machine identity's — a person's key in `federation.machineKey`
 * would otherwise put a person's token on the link.
 */
export class MachineTokenSource {
  readonly #zeroidUrl: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #token?: { value: string; claims: MachineTokenClaims };
  #pending?: Promise<string>;

  constructor(opts: { zeroidUrl: string; machineKey: string; fetchImpl?: typeof fetch; now?: () => number }) {
    this.#zeroidUrl = opts.zeroidUrl;
    this.#key = opts.machineKey;
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#now = opts.now ?? Date.now;
  }

  /** The tenant the last token spoke for: the link's. Null before the first token. */
  get tenant(): FederationTenant | null {
    return this.#token ? { accountId: this.#token.claims.accountId, projectId: this.#token.claims.projectId } : null;
  }

  /** The machine identity's subject, once a token has been had. */
  get sub(): string | null {
    return this.#token?.claims.sub ?? null;
  }

  /** A token with at least `REFRESH_MARGIN_MS` left (one fetch at a time). */
  getToken = (): Promise<string> => {
    const have = this.#token;
    if (have && have.claims.expiresAt - this.#now() > REFRESH_MARGIN_MS) return Promise.resolve(have.value);
    this.#pending ??= this.#fetchToken().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  };

  async #fetchToken(): Promise<string> {
    const value = this.#key.startsWith("zid_sk_")
      ? await exchangeKey(this.#zeroidUrl, this.#key, MACHINE_TOKEN_SCOPE, this.#fetch)
      : this.#key; // an operator who already holds a machine token
    const claims = readTokenClaims(value);
    if (!claims) throw new MachineTokenError("the machine token carries no subject, tenant or expiry");
    const extra = claims.scopes.filter((s) => s !== SCOPES.FLEET_REPLICATE);
    if (!claims.scopes.includes(SCOPES.FLEET_REPLICATE) || extra.length > 0) {
      throw new MachineTokenError(
        `federation.machineKey is not a machine identity's key (its token carries ${claims.scopes.join(", ") || "no scopes"}; a satellite's carries fleet:replicate alone): run \`codeoid federation join\``,
      );
    }
    const prior = this.#token?.claims;
    if (prior && (prior.accountId !== claims.accountId || prior.projectId !== claims.projectId || prior.sub !== claims.sub)) {
      throw new MachineTokenError("the machine key now belongs to another identity or tenant: restart the daemon");
    }
    this.#token = { value, claims };
    return value;
  }
}

/** The ZeroID `external_id` of a machine's identity. */
export function machineExternalId(machineId: string): string {
  return `codeoid-machine-${machineId.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 96)}`;
}

/**
 * Register a machine identity for this satellite, as its owner: an identity
 * allowed `fleet:replicate` only. Returns its key (shown to nobody; the caller
 * stores it 0600).
 */
export async function registerMachineIdentity(opts: {
  zeroidUrl: string;
  /** The owner's own ZeroID key: who registers, and whose tenant the machine joins. */
  ownerKey: string;
  machineId: string;
  machineLabel: string;
  fetchImpl?: typeof fetch;
}): Promise<{ machineKey: string; sub: string; accountId: string; projectId: string }> {
  // Who the owner is, and their tenant, from their own token.
  const ownerToken = await exchangeKey(opts.zeroidUrl, opts.ownerKey, SCOPES.SESSION_LIST, opts.fetchImpl);
  const owner = readTokenClaims(ownerToken);
  if (!owner) throw new MachineTokenError("your ZeroID token carries no subject or tenant");
  const ownerClaims = JSON.parse(Buffer.from(ownerToken.split(".")[1]!, "base64url").toString("utf8")) as { owner_user_id?: unknown; user_id?: unknown };
  const createdBy = [ownerClaims.owner_user_id, ownerClaims.user_id, owner.sub].find((v): v is string => typeof v === "string" && v.length > 0)!;

  const client = new ZeroIDClient({ baseUrl: opts.zeroidUrl, accountId: owner.accountId, projectId: owner.projectId, apiKey: opts.ownerKey });
  let registered: Awaited<ReturnType<typeof client.agents.register>>;
  try {
    registered = await client.agents.register({
      name: `codeoid/machine/${opts.machineLabel}`,
      external_id: machineExternalId(opts.machineId),
      identity_type: "service",
      sub_type: "api_service",
      trust_level: "first_party",
      framework: "codeoid",
      publisher: "codeoid",
      description: `codeoid federation satellite "${opts.machineLabel}"`,
      created_by: createdBy,
      allowed_scopes: [SCOPES.FLEET_REPLICATE],
      metadata: JSON.stringify({ role: "federation-satellite", machine_id: opts.machineId }),
    });
  } catch (err) {
    throw new MachineTokenError(
      `ZeroID did not register a machine identity (${err instanceof Error ? err.message : String(err)}). If your key can't register identities, create one with the fleet:replicate scope where you manage keys and pass it with --key.`,
    );
  }
  // Proves the key works and is a machine identity's before anything is saved.
  const source = new MachineTokenSource({ zeroidUrl: opts.zeroidUrl, machineKey: registered.api_key, fetchImpl: opts.fetchImpl });
  await source.getToken();
  return { machineKey: registered.api_key, sub: source.sub!, accountId: owner.accountId, projectId: owner.projectId };
}
