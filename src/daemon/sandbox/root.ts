/**
 * The daemon's own directory for what it makes for sandboxes (#448): each
 * session's private temp dir, the launchers that start a backend or a shell
 * line inside one, a check's temp dir — and every other temp entry of the
 * daemon's ({@link daemonTempDir}: sign-in homes, a check's artifacts, a
 * loop's index, pi's bridge). One per daemon process, made private
 * (mkdtemp, 0700) under the daemon's temp dir at its start, and hidden from
 * every sandbox (policy.ts): a session whose workspace is `/tmp` or `/` must
 * not reach another session's temp dir, or rewrite a launcher that would then
 * run outside its sandbox, and Claude's own sandbox, which keeps the host's
 * `/tmp`, must not read a sign-in made while it runs.
 */

import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let root: string | null = null;

/** The directory (made on first use; made again, at the same path, if a temp cleaner removed it). */
// paths: the daemon's private dir: made 0700 by it, exclusive, never a link, which no sandbox sees
export function sandboxRoot(): string {
  if (!root) {
    const made = mkdtempSync(join(tmpdir(), "codeoid-sandbox-"));
    root = made;
    // Gone with the daemon (a killed one's stays until the OS cleans its temp dir).
    process.once("exit", () => {
      try {
        rmSync(made, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    });
    return root;
  }
  try {
    const st = lstatSync(root);
    if (st.isDirectory() && !st.isSymbolicLink() && (typeof process.getuid !== "function" || st.uid === process.getuid())) return root;
    throw new Error(`${root} isn't this daemon's directory any more`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Exclusive: if someone else made it meanwhile, this throws rather than use theirs.
    mkdirSync(root, { mode: 0o700 });
    return root;
  }
}

/** The root, when it has been made (for the hidden list: nothing to hide before). */
export function sandboxRootIfMade(): string | null {
  return root;
}

/**
 * A fresh private dir of the daemon's own, `<root>/<prefix>XXXXXX`: under the
 * root every sandbox hides, whenever it is made (a sign-in started after a
 * session's sandbox was built is hidden from it too).
 // paths: the daemon's private dir (sandboxRoot)
 */
export function daemonTempDir(prefix: string): string {
  return mkdtempSync(join(sandboxRoot(), prefix));
}

/** A path for a temp file of the daemon's own (not made), under the root every sandbox hides. */
export function daemonTempPath(name: string): string {
  return join(sandboxRoot(), name);
}

// paths: a look at the host's temp dir for daemons' private dirs, no write
/** Every daemon's root in `tmp` (this one's, another's, a killed one's): `codeoid-sandbox-*`. */
export function sandboxRootsIn(tmp: string = tmpdir()): string[] {
  try {
    return readdirSync(tmp)
      .filter((n) => n.startsWith("codeoid-sandbox-"))
      .map((n) => join(tmp, n));
  } catch {
    return [];
  }
}

/** Where every launcher lives: `<this>…/launch-<n>` (opencode's shell shim checks the prefix). */
export function launcherRoot(): string {
  return join(sandboxRoot(), "launch-");
}

/** The parent of every daemon's private-homes root, under a transcripts dir. */
export const PRIVATE_HOMES_DIR = "sandbox-homes";

const homesRoots = new Map<string, string>();

/**
 * Remove the private-homes roots in `<transcriptDir>/sandbox-homes` that no
 * live process owns: those of a daemon that was killed (its exit hook never
 * ran), whose copies of backend logins would otherwise stay on disk. A root is
 * kept when its `<pid>` is alive, unless that pid is this process and the root
 * isn't one it made (a killed daemon that had the same pid: pid 1 in a
 * container, a fixed start order). The daemon calls this at start, once it
 * holds the transcripts dir's lock; privateHomesRoot calls it before making one.
 * Returns how many it removed.
 */
// paths: the daemon's own transcripts dir (locked to it, hidden from every sandbox): removes only `<pid>-*` entries no live process owns
export function sweepPrivateHomes(transcriptDir: string): number {
  const parent = join(resolve(transcriptDir), PRIVATE_HOMES_DIR);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const mine = new Set(homesRoots.values());
  let removed = 0;
  for (const name of readdirSync(parent)) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1]);
    if (!pid) continue;
    const path = join(parent, name);
    if (pid === process.pid ? mine.has(path) : pidAlive(pid)) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      removed++;
    } catch {
      /* best effort: the next sweep tries again */
    }
  }
  return removed;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: alive, someone else's.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * This daemon's root for backends' private homes (backend-home.ts), kept out
 * of the host's temp dir: `<transcriptDir>/sandbox-homes/<pid>-XXXXXX`.
 *
 * A backend whose own sandbox runs inside codeoid's (Codex on bubblewrap)
 * finds its home's helpers through paths in that home, and its sandbox gives
 * `/tmp` a fresh mount: a home under the host's `/tmp` (the sandbox root)
 * isn't there inside it, so codex can't exec `codex-linux-sandbox` (its arg0
 * helper in `$CODEX_HOME/tmp/arg0-linux`) and every command fails. The
 * transcripts dir is the daemon's own, locked to it (data-lock.ts) and hidden
 * from every sandbox (policy.ts `daemonOwnedDirs`); a home in it is bound into
 * a backend's sandbox at its own path, as the session's state dirs are.
 *
 * Made 0700 on first use and removed when the daemon exits. A killed daemon's
 * root, which the OS no longer cleans as it did under /tmp, is swept
 * ({@link sweepPrivateHomes}) when a daemon starts and again when it makes its own.
 */
// paths: the daemon's own transcripts dir (locked to it, hidden from every sandbox): its private homes root, 0700
export function privateHomesRoot(transcriptDir: string): string {
  const parent = join(resolve(transcriptDir), PRIVATE_HOMES_DIR);
  const known = homesRoots.get(parent);
  if (known) {
    try {
      const st = lstatSync(known);
      if (st.isDirectory() && !st.isSymbolicLink()) return known;
    } catch {
      /* removed under us: made again below */
    }
  }
  sweepPrivateHomes(transcriptDir);
  const made = mkdtempSync(join(parent, `${process.pid}-`));
  homesRoots.set(parent, made);
  process.once("exit", () => {
    try {
      rmSync(made, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
  return made;
}
