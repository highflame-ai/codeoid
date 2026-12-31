/**
 * `codeoid federation join | hub | leave`: what each writes to the
 * `federation` block of config.json. Pure but for the ZeroID calls it is
 * handed, so the commands in cli.ts only read input and print.
 */

import { hostname } from "node:os";
import { MachineTokenSource, registerMachineIdentity } from "../daemon/federation/machine-token.js";
import { federationUrl, isPrivateHost } from "../daemon/federation/satellite.js";

export type FederationBlock = Record<string, unknown>;

export interface JoinOptions {
  hubUrl: string;
  machineId?: string;
  label?: string;
  /** A machine key the owner made elsewhere (`--key`), instead of registering one. */
  suppliedKey?: string;
  /** `--insecure`: plain ws:// to a private-network hub. */
  insecure?: boolean;
  /** `--new-identity`: register afresh even when a machine key is already stored. */
  newIdentity?: boolean;
}

export interface JoinResult {
  block: FederationBlock;
  machineId: string;
  /** The machine identity's subject at ZeroID. */
  sub: string;
  /** Where the key came from. */
  identity: "registered" | "supplied" | "kept";
  notes: string[];
}

export class FederationCliError extends Error {}

const MACHINE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The hub URL as stored: checked as the daemon will check it, without a path. */
export function normalizeHubUrl(input: string, insecure: boolean): string {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    throw new FederationCliError(`Not a URL: ${input}`);
  }
  if (!["https:", "http:", "wss:", "ws:"].includes(url.protocol)) throw new FederationCliError(`The hub URL must be https:// (or wss://): ${input}`);
  if (url.username || url.password) throw new FederationCliError("The hub URL must not carry a username or password");
  try {
    federationUrl(url.toString(), insecure);
  } catch (err) {
    const plain = url.protocol === "http:" || url.protocol === "ws:";
    throw new FederationCliError(
      plain && isPrivateHost(url.hostname) && !insecure
        ? `${url.protocol}//${url.host} is not encrypted. If the hub is only reachable over your VPN or tailnet, add --insecure; otherwise put TLS in front of it and use https://.`
        : err instanceof Error
          ? err.message
          : String(err),
    );
  }
  return `${url.protocol}//${url.host}`;
}

/**
 * Work out the `federation` block for a satellite of `hubUrl`: its machine id,
 * and a machine key that is proven to yield a `fleet:replicate`-only token
 * before anything is written.
 */
export async function joinFederation(
  current: FederationBlock,
  opts: JoinOptions,
  env: { zeroidUrl: string; ownerKey?: string; fetchImpl?: typeof fetch },
): Promise<JoinResult> {
  const insecure = opts.insecure ?? current.allowInsecureUpstream === true;
  const upstream = normalizeHubUrl(opts.hubUrl, insecure);
  const machineId = opts.machineId ?? (typeof current.machineId === "string" ? current.machineId : hostname().slice(0, 128));
  if (!MACHINE_ID.test(machineId)) throw new FederationCliError(`Not a machine id (letters, digits, . _ -): ${machineId || "(empty)"}. Pass --machine-id.`);
  const machineLabel = opts.label ?? (typeof current.machineLabel === "string" ? current.machineLabel : machineId);
  const notes: string[] = [];

  const stored = typeof current.machineKey === "string" && current.machineKey ? current.machineKey : undefined;
  let machineKey: string;
  let identity: JoinResult["identity"];
  if (opts.suppliedKey) {
    machineKey = opts.suppliedKey;
    identity = "supplied";
  } else if (stored && !opts.newIdentity && (opts.machineId === undefined || opts.machineId === current.machineId)) {
    machineKey = stored;
    identity = "kept";
  } else {
    if (!env.ownerKey || !env.ownerKey.startsWith("zid_sk_")) {
      throw new FederationCliError("Registering a machine identity needs your ZeroID key: run `codeoid login` first, or pass a machine key with --key.");
    }
    const reg = await registerMachineIdentity({ zeroidUrl: env.zeroidUrl, ownerKey: env.ownerKey, machineId, machineLabel, fetchImpl: env.fetchImpl });
    machineKey = reg.machineKey;
    identity = "registered";
    if (stored) notes.push("A new machine identity was registered. The hub still has this machine id under the old one and will refuse the link until that machine is removed there, or you join under another --machine-id.");
  }
  // Proven before it is written: the key yields a token, and that token is a machine's.
  const source = new MachineTokenSource({ zeroidUrl: env.zeroidUrl, machineKey, fetchImpl: env.fetchImpl });
  await source.getToken();
  const sub = source.sub!;

  const block: FederationBlock = { ...current, role: "satellite", upstream, machineId, machineLabel, machineKey };
  if (insecure) block.allowInsecureUpstream = true;
  else delete block.allowInsecureUpstream;
  return { block, machineId, sub, identity, notes };
}

/** The `federation` block of a hub. */
export function hubFederation(current: FederationBlock, opts: { machineId?: string; label?: string }): FederationBlock {
  const machineId = opts.machineId ?? (current.role === "hub" && typeof current.machineId === "string" ? current.machineId : "hub");
  if (!MACHINE_ID.test(machineId)) throw new FederationCliError(`Not a machine id (letters, digits, . _ -): ${machineId}`);
  const block: FederationBlock = { ...current, role: "hub", machineId, machineLabel: opts.label ?? (current.role === "hub" && typeof current.machineLabel === "string" ? current.machineLabel : machineId) };
  delete block.upstream;
  delete block.allowInsecureUpstream;
  return block;
}

/** Standalone again. The machine key stays, so joining again is the same machine to the hub. */
export function leaveFederation(current: FederationBlock): FederationBlock {
  const block: FederationBlock = { ...current, role: "standalone" };
  delete block.upstream;
  delete block.allowInsecureUpstream;
  if (current.role === "hub") delete block.machineId;
  return block;
}
