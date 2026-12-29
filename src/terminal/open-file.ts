/**
 * `codeoid open <session> <file>`: fetch a file from a session's workdir
 * through the daemon (so it works against a remote daemon too) and show it.
 *
 * Only a raster image (PNG, JPEG, GIF, WebP, judged from its bytes) is handed
 * to the system's viewer, written to a private temp dir under a name codeoid
 * makes from the sniffed type: the agent chose the file's name and contents,
 * and a system opener picks a program by name — a `.desktop`, `.html`, `.sh`
 * or SVG (which a browser would open, running its scripts) must never reach
 * one. Anything else can be saved with `--output` or written to stdout.
 */

import { mkdtemp, open as openFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { RASTER_EXTENSION, sniffImageType, type RasterMediaType } from "@highflame/codeoid-core";

import type { FsReadResultMsg } from "../protocol/types.js";

/** The daemon's read ceiling (fs.ts ABSOLUTE_MAX_READ_BYTES): asked for, so an image arrives whole. */
export const OPEN_MAX_BYTES = 10 * 1024 * 1024;

/** The file's bytes as the daemon sent them. */
export function resultBytes(r: Pick<FsReadResultMsg, "content" | "encoding">): Buffer {
  return r.encoding === "base64" ? Buffer.from(r.content, "base64") : Buffer.from(r.content, "utf8");
}

export type OpenPlan =
  | { kind: "view"; bytes: Buffer; type: RasterMediaType; fileName: string }
  | { kind: "refuse"; reason: string };

/**
 * What to do with a read file when no `--output`/`--stdout` was given: view a
 * raster image, refuse anything else with a reason that says what would work.
 */
export function planOpen(r: Pick<FsReadResultMsg, "path" | "content" | "encoding" | "truncated" | "size" | "mimeType">): OpenPlan {
  if (r.truncated) {
    return { kind: "refuse", reason: `${r.path} is ${r.size} bytes, more than the ${OPEN_MAX_BYTES / (1024 * 1024)} MiB the daemon reads.` };
  }
  const bytes = resultBytes(r);
  const type = sniffImageType(bytes);
  if (!type) {
    const what = r.mimeType === "image/svg+xml"
      ? "is an SVG; it isn't handed to your system's viewer, which is often a browser that would run scripts in it"
      : "isn't a PNG, JPEG, GIF or WebP image";
    return { kind: "refuse", reason: `${r.path} ${what}. Save a copy with --output <path>, or print it with --stdout.` };
  }
  return { kind: "view", bytes, type, fileName: tempFileName(r.path, type) };
}

/**
 * A temp file name for an image: the file's own name reduced to plain
 * characters, its extension replaced by the sniffed type's.
 */
export function tempFileName(filePath: string, type: RasterMediaType): string {
  const base = path.posix.basename(filePath.replace(/\\/g, "/"));
  const stem = base.replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64) || "image";
  return `${stem}.${RASTER_EXTENSION[type]}`;
}

/** The program that shows a file on this platform, or null where codeoid knows none. */
export function openerCommand(platform: NodeJS.Platform, file: string): string[] | null {
  if (platform === "darwin") return ["open", file];
  if (platform === "win32") return ["explorer.exe", file];
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") return ["xdg-open", file];
  return null;
}

/** Write an image to a fresh private temp dir (0700, the file 0600); its path. */
export async function writeTempImage(plan: Extract<OpenPlan, { kind: "view" }>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codeoid-open-"));
  const file = path.join(dir, plan.fileName);
  await writeFile(file, plan.bytes, { mode: 0o600, flag: "wx" });
  return file;
}

/** Save the bytes at `dest`; refuses to replace a file unless `force`. */
export async function saveBytes(dest: string, bytes: Buffer, force: boolean): Promise<void> {
  const handle = await openFile(dest, force ? "w" : "wx", 0o644);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
}
