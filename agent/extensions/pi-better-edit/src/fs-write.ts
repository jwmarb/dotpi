import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, parse, resolve, sep } from "node:path";
import { remoteEnabled, remoteOps } from "./remote-ops.js";
import { DomainError } from "./domain-errors.js";
import { errCode } from "./utils.js";
import { reportDiagnostic } from "./diagnostics.js";

export async function resolveTarget(path: string): Promise<string> {
  if (path.includes("\0"))
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: "Path contains null byte.",
    });
  // Task 11 seam (pi-remote plan): in remote mode the path is returned UNCHANGED — the
  // tunnel applies the path policy (mapPath), and a local lstat symlink walk would resolve
  // a remote path against the local tree, which is the leak the spec bars.
  if (remoteEnabled()) return path;
  const absolutePath = resolve(path);
  const { root } = parse(absolutePath);
  const parts = absolutePath
    .slice(root.length)
    .split(sep)
    .filter((part) => part.length > 0);
  const visitedSymlinks = new Set<string>();

  async function resParts(currentPath: string, remainingParts: string[]): Promise<string> {
    if (remainingParts.length === 0) {
      return currentPath;
    }

    const [nextPart, ...tail] = remainingParts;
    const candidatePath = join(currentPath, nextPart);

    try {
      const candidateStats = await lstat(candidatePath);
      if (!candidateStats.isSymbolicLink()) {
        return resParts(candidatePath, tail);
      }

      if (visitedSymlinks.has(candidatePath)) {
        const error = new Error(
          `Too many symbolic links while resolving ${path}`,
        ) as NodeJS.ErrnoException;
        error.code = "ELOOP";
        throw error;
      }
      visitedSymlinks.add(candidatePath);

      const linkTargetPath = resolve(dirname(candidatePath), await readlink(candidatePath));
      const targetParts = linkTargetPath
        .slice(parse(linkTargetPath).root.length)
        .split(sep)
        .filter((part) => part.length > 0);
      return resParts(parse(linkTargetPath).root, [...targetParts, ...tail]);
    } catch (error: unknown) {
      if (errCode(error) === "ENOENT") {
        return join(candidatePath, ...tail);
      }
      throw error;
    }
  }

  return resParts(root, parts);
}

const TEMP_PREFIX = ".tmp-";
const TEMP_UUID_RE = /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STALE_TEMP_MS = 60 * 60 * 1000;
const sweptDirs = new Set<string>();

async function sweepStaleTemps(dir: string): Promise<void> {
  if (sweptDirs.has(dir)) return;
  sweptDirs.add(dir);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isFile() || !TEMP_UUID_RE.test(entry.name)) continue;
      const tempPath = join(dir, entry.name);
      try {
        const stats = await stat(tempPath);
        if (now - stats.mtimeMs > STALE_TEMP_MS) {
          await rm(tempPath, { force: true });
        }
      } catch (error: unknown) {
        reportDiagnostic("fs-write", "[fs-write] failed to inspect stale temp", error);
      }
    }
  } catch (error: unknown) {
    reportDiagnostic("fs-write", "[fs-write] failed to sweep stale temps", error);
  }
}

async function syncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error: unknown) {
    reportDiagnostic("fs-write", "[fs-write] failed to sync directory", error);
  }
}

/**
 * (04b-rem P2-3) THE byte-level read primitive of the file layer — one owner for "the bytes this
 * file holds right now". Every restore/compare site (cut repair's state oracle, both undo
 * validations, the cut transaction's pre-image capture) reads through here and compares with
 * `Buffer.equals`, so a byte-identity claim is never silently degraded to a string equality made
 * after a decode the write never inverted.
 */
export async function readBytes(path: string): Promise<Buffer> {
  if (path.includes("\0"))
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: "Path contains null byte.",
    });
  // Task 11 seam: in remote mode the bytes come over the tunnel. `opsFor` is the policy
  // gate (agent dir + project .pi stay local, out-of-root is a loud error) and it throws
  // when the host's tunnel is not ready — never a silent local read.
  const ops = remoteOps();
  if (ops) return ops.readFile(path);
  return readFile(await resolveTarget(path));
}

export async function writeAtomic(path: string, content: string | Buffer): Promise<void> {
  if (path.includes("\0"))
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: "Path contains null byte.",
    });
  // Task 11 seam: in remote mode the write goes through the tunnel (the agent's write_file
  // is atomic — temp in the same directory, chmod, rename — and creates parents itself;
  // the mkdir keeps the local contract's guarantee explicit). A down tunnel throws loudly.
  const remote = remoteOps();
  if (remote) {
    await remote.mkdir(dirname(path));
    await remote.writeFile(path, content);
    return;
  }
  const targetPath = await resolveTarget(path);

  let existingStats: Awaited<ReturnType<typeof stat>> | null = null;
  try {
    existingStats = await stat(targetPath);
  } catch (error: unknown) {
    if (errCode(error) !== "ENOENT") {
      throw error;
    }
  }

  if (existingStats && existingStats.nlink > 1) {
    await writeFile(targetPath, content, "utf-8");
    return;
  }

  const dir = dirname(targetPath);
  await sweepStaleTemps(dir);
  const tempPath = join(dir, `${TEMP_PREFIX}${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  const tempHandle = await open(tempPath, "wx", 0o600);
  try {
    await tempHandle.writeFile(content, "utf-8");
    if (existingStats) {
      await tempHandle.chmod(existingStats.mode & 0o7777);
    }
    await tempHandle.sync();
  } catch (error: unknown) {
    await tempHandle.close();
    try {
      await rm(tempPath, { force: true });
    } catch (error: unknown) {
      reportDiagnostic("fs-write", "[fs-write] failed to remove temp file", error);
    }
    throw error;
  }
  try {
    await tempHandle.close();
    await rename(tempPath, targetPath);
    await syncDir(dir);
  } catch (error: unknown) {
    if (process.platform === "win32" && errCode(error) === "EPERM") {
      try {
        await writeFile(targetPath, content, "utf-8");
        return;
      } finally {
        try {
          await rm(tempPath, { force: true });
        } catch (error: unknown) {
          reportDiagnostic("fs-write", "[fs-write] failed to remove temp file", error);
        }
      }
    }
    try {
      await rm(tempPath, { force: true });
    } catch (error: unknown) {
      reportDiagnostic("fs-write", "[fs-write] failed to remove temp file", error);
    }
    throw error;
  }
}
