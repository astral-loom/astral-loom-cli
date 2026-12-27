import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

export interface AtomicWriteOptions {
  /** Permission bits for the new file (POSIX). Defaults to owner read/write only. */
  mode?: number;
}

/** Group/other permission bits that should never be set on a file holding secrets. */
export const INSECURE_PERMISSION_BITS = 0o077;

/**
 * Writes `content` to `targetPath` so that readers only ever see the old file or
 * the complete new one, never a truncated mix.
 *
 * The data goes to a sibling temp file (same directory, so the rename never
 * crosses a filesystem), created exclusively with `mode`, flushed with `fsync`,
 * then renamed over the target. If any step fails the temp file is removed and
 * the original target is left untouched. On Windows `rename` replaces an
 * existing file too (Node uses `MoveFileEx` with `MOVEFILE_REPLACE_EXISTING`).
 */
export function writeFileAtomic(
  targetPath: string,
  content: string,
  { mode = 0o600 }: AtomicWriteOptions = {},
): void {
  const tempPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let fd: number | undefined;
  try {
    // 'wx' fails if the name already exists, so we never write through a planted symlink.
    fd = openSync(tempPath, 'wx', mode);
    writeSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, targetPath);
  } catch (error: unknown) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The descriptor is unusable already; the unlink below still runs.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // Nothing to clean up if the temp file was never created.
    }
    throw error;
  }
}

/**
 * Returns a warning when a sensitive file (config, keystore) is readable or
 * writable by group or others, or `null` when it is fine.
 *
 * POSIX only: on Windows, access is governed by ACLs and the `mode` that
 * `stat` reports is synthesised from the read-only attribute, so its group and
 * other bits mean nothing and checking them would warn on every file.
 * A missing file is not a warning either.
 */
export function checkFilePermissions(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === 'win32') return null;
  let mode: number;
  try {
    mode = statSync(filePath).mode;
  } catch {
    return null;
  }
  const loose = mode & INSECURE_PERMISSION_BITS;
  if (loose === 0) return null;
  const octal = (mode & 0o777).toString(8).padStart(3, '0');
  return (
    `Warning: ${filePath} has permissions ${octal}, so other users on this machine can access it. ` +
    `Run "chmod 600 ${filePath}" to restrict it to your user.`
  );
}
