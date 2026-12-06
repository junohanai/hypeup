import * as fileSystem from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { Stats } from "node:fs";

export const DISCOVERY_CHROME_PROFILE = "/vercel/sandbox/lens-chrome-profile";
const singletonNames = [
  "SingletonSocket",
  "SingletonCookie",
  "SingletonLock",
] as const;
type LockFileSystem = Pick<
  typeof fileSystem,
  "lstat" | "readlink" | "realpath" | "readdir" | "readFile" | "unlink"
>;

const missing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH";
};

async function stat(fs: LockFileSystem, path: string) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (!missing(error)) throw error;
    return null;
  }
}

function sameFile(before: Stats, after: Stats | null) {
  return after !== null && before.ino === after.ino && before.dev === after.dev;
}

async function profileProcessPresent(fs: LockFileSystem, profile: string) {
  for (const id of await fs.readdir("/proc")) {
    if (!/^[1-9]\d*$/.test(id)) continue;
    const proc = `/proc/${id}`;
    let args: string[];
    try {
      args = (await fs.readFile(`${proc}/cmdline`, "utf8")).split("\0");
    } catch (error) {
      if (!missing(error)) throw error;
      continue; // A process exited while enumerating /proc.
    }
    for (const [index, argument] of args.entries()) {
      if (
        argument !== "--user-data-dir" &&
        !argument.startsWith("--user-data-dir=")
      )
        continue;
      const dir = argument.includes("=")
        ? argument.slice("--user-data-dir=".length)
        : args[index + 1];
      if (!dir || dir.startsWith("--")) return true;
      try {
        const path = isAbsolute(dir)
          ? resolve(dir)
          : resolve(await fs.readlink(`${proc}/cwd`), dir);
        if (
          path === DISCOVERY_CHROME_PROFILE ||
          path === profile ||
          (await fs.realpath(path)) === profile
        )
          return true;
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
  }
  return false;
}

/** Called only by the worker command holding the shared browser lease. */
export async function prepareDiscoveryChromeProfile({
  fs = fileSystem,
  platform = process.platform,
  host = hostname(),
}: {
  fs?: LockFileSystem;
  platform?: NodeJS.Platform;
  host?: string;
} = {}): Promise<boolean> {
  if (platform !== "linux") return true;
  try {
    const directory = await stat(fs, DISCOVERY_CHROME_PROFILE);
    if (!directory) return true;
    if (!directory.isDirectory() || directory.isSymbolicLink()) return false;

    const lockPath = `${DISCOVERY_CHROME_PROFILE}/SingletonLock`;
    const lock = await stat(fs, lockPath);
    if (!lock) return true; // Without an owner record, Chromium owns recovery.
    if (!lock.isSymbolicLink()) return false;
    const target = await fs.readlink(lockPath);
    const owner = /^([a-z0-9_.-]{1,253})-([1-9]\d{0,9})$/i.exec(target);
    if (!owner || Number(owner[2]) > 2_147_483_647 || !host) return false;
    const sameHost =
      owner[1].split(".")[0].toLowerCase() === host.split(".")[0].toLowerCase();
    const localPidExists = async () =>
      sameHost && Boolean(await stat(fs, `/proc/${owner[2]}`));
    if (await localPidExists()) return false;

    const links = [{ path: lockPath, before: lock, target }];
    for (const name of singletonNames.slice(0, -1)) {
      const path = `${DISCOVERY_CHROME_PROFILE}/${name}`;
      const before = await stat(fs, path);
      if (!before) continue;
      if (!before.isSymbolicLink()) return false;
      links.unshift({ path, before, target: await fs.readlink(path) });
    }
    if (
      (await profileProcessPresent(
        fs,
        await fs.realpath(DISCOVERY_CHROME_PROFILE),
      )) ||
      (await localPidExists())
    )
      return false;
    if (!sameFile(directory, await stat(fs, DISCOVERY_CHROME_PROFILE)))
      return false;
    for (const link of links) {
      const current = await stat(fs, link.path);
      if (
        !current?.isSymbolicLink() ||
        !sameFile(link.before, current) ||
        (await fs.readlink(link.path)) !== link.target
      )
        return false;
    }
    // Unlink the link itself (never its target), with the owner record last.
    for (const { path } of links) await fs.unlink(path);
    return true;
  } catch {
    return false; // Blurred ownership/permissions are not evidence of staleness.
  }
}
