/**
 * Antigravity CLI (`agy`) binary resolution — config override → system PATH
 * → the installer's default location.
 *
 * No bundled fallback: `agy` is Google's native binary, installed by its own
 * installer (it updates itself). The installer puts it in `~/.local/bin`,
 * which a daemon started as a service often doesn't have on its PATH, so that
 * directory is looked in last — otherwise an installed `agy` would show as
 * "not installed".
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ANTIGRAVITY_INSTALL_HINT =
  "no agy binary found — install the Antigravity CLI (https://antigravity.google/download) " +
  "or point providers.antigravity.command at a binary";

export interface AntigravityResolution {
  command: string;
  source: "config" | "path" | "install-dir";
}

export function resolveAntigravityCommand(
  configured: string | undefined,
  env: Record<string, string | undefined> = process.env,
  home: string = env.HOME || homedir(),
): AntigravityResolution | null {
  // An explicit override is verified, so a typo is loud at startup rather
  // than a first-turn spawn failure — and never falls back to another binary.
  if (configured !== undefined && configured !== "agy") {
    if (configured.includes("/")) return existsSync(configured) ? { command: configured, source: "config" } : null;
    const found = Bun.which(configured, { PATH: env.PATH ?? "" });
    return found ? { command: found, source: "config" } : null;
  }
  const onPath = Bun.which("agy", { PATH: env.PATH ?? "" });
  if (onPath) return { command: onPath, source: "path" };
  const installed = join(home, ".local", "bin", "agy");
  return existsSync(installed) ? { command: installed, source: "install-dir" } : null;
}
