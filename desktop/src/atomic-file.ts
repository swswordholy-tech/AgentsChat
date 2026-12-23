/**
 * Atomic Private-Temp & Symlink-Safe File IO Helpers.
 *
 * Absorbed from Orca's `src/main/daemon/endpoint/publication/daemon-endpoint-ownership.ts`
 * (private `.p.<pid>.<nonce>.tmp` staging + `linkSync` exclusive publish / `renameSync`
 * atomic replace) and `native/journal-file-lock` (`O_NOFOLLOW` single-FD reads):
 * - Eliminates shared/predictable `.tmp.<pid>` collisions and umask mode leaks.
 * - Refuses symlinked parent directories and symlinked target files on both reads and writes.
 * - Uses `linkSync` + `unlinkSync` for `exclusive: true` credential creation so an
 *   interrupted write never leaves a truncated profile at the destination path and
 *   never overwrites an existing file.
 * - Always cleans up its private staging file on error (zero orphaned `.tmp` residue).
 *
 * Pure TypeScript — zero runtime `"electron"` imports.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_MAX_READ_BYTES = 1_048_576; // 1 MiB
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export interface AtomicWriteOptions {
  readonly mode?: number;
  /** When true, publish atomically via `linkSync` so preexisting files throw `EEXIST`. */
  readonly exclusive?: boolean;
}

/**
 * Safely read a regular (non-symlink) UTF-8 file with a strict byte ceiling,
 * using `O_NOFOLLOW` + `fstatSync` to narrow TOCTOU symlink swaps.
 * Returns `null` when the file does not exist (`ENOENT`); throws on symlinks/oversized files.
 */
export function readRegularFileBounded(filePath: string, maxBytes = DEFAULT_MAX_READ_BYTES): string | null {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing to read symlink or non-regular file: ${filePath}`);
  }
  if (lst.size > maxBytes) {
    throw new Error(`File exceeds max byte limit (${maxBytes}): ${filePath}`);
  }

  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Refusing to read non-regular file descriptor: ${filePath}`);
    }
    if (fst.size > maxBytes) {
      throw new Error(`File exceeds max byte limit (${maxBytes}): ${filePath}`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

/**
 * Write `content` atomically to `filePath` via a private `0600` nonce-tagged
 * temp file, refusing symlinked parents or targets.
 */
export function writeFileAtomically(filePath: string, content: string, opts: AtomicWriteOptions = {}): void {
  const mode = opts.mode ?? 0o600;
  const exclusive = opts.exclusive === true;
  const parentDir = dirname(filePath);

  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const parentStat = lstatSync(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Refusing to write into symlinked or non-directory parent: ${parentDir}`);
  }

  try {
    const targetStat = lstatSync(filePath);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      throw new Error(`Refusing to write through symlink or non-regular target: ${filePath}`);
    }
    if (exclusive) {
      const err: any = new Error(`Target file already exists: ${filePath}`);
      err.code = "EEXIST";
      throw err;
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }

  const nonce = randomBytes(8).toString("hex");
  const tmpPath = join(parentDir, `.p.${process.pid}.${nonce}.tmp`);
  let tmpCreated = false;
  try {
    writeFileSync(tmpPath, content, { flag: "wx", mode });
    tmpCreated = true;
    if (process.platform !== "win32") {
      chmodSync(tmpPath, mode);
    }

    // Re-verify parent & target immediately before atomic publish.
    const recheckParent = lstatSync(parentDir);
    if (recheckParent.isSymbolicLink() || !recheckParent.isDirectory()) {
      throw new Error(`Refusing to publish into symlinked parent: ${parentDir}`);
    }
    try {
      const recheckTarget = lstatSync(filePath);
      if (recheckTarget.isSymbolicLink() || !recheckTarget.isFile()) {
        throw new Error(`Refusing to overwrite symlinked target: ${filePath}`);
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }

    if (exclusive) {
      try {
        linkSync(tmpPath, filePath);
      } catch (linkErr: any) {
        // Fallback for filesystems where hard links are unsupported (EXDEV/EPERM/ENOSYS/ENOTSUP).
        if (linkErr?.code === "EEXIST") throw linkErr;
        if (["EXDEV", "EPERM", "ENOSYS", "ENOTSUP"].includes(String(linkErr?.code))) {
          writeFileSync(filePath, content, { flag: "wx", mode });
          if (process.platform !== "win32") chmodSync(filePath, mode);
        } else {
          throw linkErr;
        }
      }
      try {
        unlinkSync(tmpPath);
        tmpCreated = false;
      } catch {}
    } else {
      renameSync(tmpPath, filePath);
      tmpCreated = false;
    }
  } finally {
    if (tmpCreated) {
      try {
        unlinkSync(tmpPath);
      } catch {}
    }
  }
}
