/**
 * What an Antigravity sign-in runs inside.
 *
 * WHY. The Antigravity CLI keeps its login in the desktop keyring whenever it
 * can reach one, and writes the `antigravity-oauth-token` file only when it
 * can't. A sign-in for a NAMED account must land in that account's file — in
 * the keyring it would replace the machine's own Antigravity login (the one
 * the desktop app and an unsandboxed `agy` use), and the account would hold
 * nothing. Unsetting variables is not enough: verified (agy 1.5.25), it still
 * finds the session bus from the user id (`/run/user/<uid>/bus`) with
 * `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR` and `DISPLAY` all unset.
 *
 * So the command runs in a bubblewrap mount namespace that is the machine as
 * it is, except the session's runtime dir (keyring, D-Bus, agent sockets) is
 * an empty tmpfs and the variables naming a bus or display are gone. With no
 * keyring the CLI falls back to its file, in the staging home.
 *
 * Where that can't be guaranteed the sign-in is refused, never run unconfined:
 * off Linux, without bwrap, or when the session bus is an abstract socket
 * (which a mount namespace doesn't hide).
 */

import { existsSync, realpathSync } from "node:fs";

/** Variables that point a process at a session bus or a display it could autolaunch one from. */
const BUS_VARIABLES = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY"] as const;

export class LoginConfinementError extends Error {
  override name = "LoginConfinementError";
}

export interface LoginConfinementInputs {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  uid?: number;
  /** The bwrap binary; default: the one on PATH. */
  bwrap?: string | null;
  exists?: (path: string) => boolean;
  realpath?: (path: string) => string;
}

function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * `argv` (the sign-in command) wrapped so it can't reach the keyring, with
 * `HOME` set to the staging home. Throws {@link LoginConfinementError} when
 * that can't be guaranteed here.
 */
export function confineAntigravityLogin(argv: readonly string[], home: string, inputs: LoginConfinementInputs = {}): string[] {
  const env = inputs.env ?? process.env;
  const platform = inputs.platform ?? process.platform;
  const exists = inputs.exists ?? existsSync;
  if (platform !== "linux") {
    throw new LoginConfinementError(
      "An Antigravity sign-in needs Linux: codeoid must keep it away from the machine's keyring (with bubblewrap), and can't do that here.",
    );
  }
  const bwrap = inputs.bwrap === undefined ? Bun.which("bwrap", { PATH: env.PATH ?? "" }) : inputs.bwrap;
  if (!bwrap) {
    throw new LoginConfinementError(
      "An Antigravity sign-in needs bubblewrap (bwrap), to keep it away from the machine's keyring — install it and try again.",
    );
  }
  if (/(?:^|;)unix:abstract=/.test(env.DBUS_SESSION_BUS_ADDRESS ?? "")) {
    throw new LoginConfinementError(
      "This machine's session bus is an abstract socket, which codeoid can't hide from an Antigravity sign-in — the login would go to the machine's keyring.",
    );
  }
  const uid = inputs.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const runtimeDirs = new Set<string>();
  if (env.XDG_RUNTIME_DIR) runtimeDirs.add(env.XDG_RUNTIME_DIR);
  if (uid !== undefined) {
    runtimeDirs.add(`/run/user/${uid}`);
    // Where /var/run isn't a link to /run, its own copy.
    runtimeDirs.add(`/var/run/user/${uid}`);
  }
  // Each once, by where it really is (`/var/run` is a link to `/run` on most systems).
  const real = inputs.realpath ?? realOr;
  const hide = [...new Set([...runtimeDirs].filter((d) => exists(d)).map((d) => real(d)))].flatMap((d) => ["--tmpfs", d]);
  return [
    bwrap,
    "--die-with-parent",
    // Its own process tree and /proc: no way into the desktop's through
    // /proc/<pid>/root, where the runtime dir is still the real one.
    "--unshare-pid",
    "--unshare-ipc",
    "--dev-bind",
    "/",
    "/",
    "--proc",
    "/proc",
    ...hide,
    ...BUS_VARIABLES.flatMap((v) => ["--unsetenv", v]),
    "--setenv",
    "HOME",
    home,
    "--",
    ...argv,
  ];
}
