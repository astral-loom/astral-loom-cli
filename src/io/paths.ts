import { homedir as osHomedir } from 'node:os';
import { posix, win32 } from 'node:path';

export interface HomeDirSources {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: () => string;
  cwd?: () => string;
}

/**
 * Finds the user's home directory without throwing.
 *
 * Order: `HOME` on POSIX; `USERPROFILE`, then `HOMEDRIVE`+`HOMEPATH`, then `HOME`
 * on Windows; then `os.homedir()`; and finally the working directory, so a
 * sandbox or service account with no home still gets a usable path instead of
 * crashing `loom --help`. Empty variables count as unset.
 */
export function resolveHomeDir({
  env = process.env,
  platform = process.platform,
  homedir = osHomedir,
  cwd = process.cwd,
}: HomeDirSources = {}): string {
  const pick = (value: string | undefined) => (value && value.trim() !== '' ? value : undefined);
  const fromEnv =
    platform === 'win32'
      ? (pick(env.USERPROFILE) ??
        (pick(env.HOMEDRIVE) && pick(env.HOMEPATH)
          ? `${env.HOMEDRIVE}${env.HOMEPATH}`
          : undefined) ??
        pick(env.HOME))
      : pick(env.HOME);
  if (fromEnv) return fromEnv;
  try {
    const fromOs = pick(homedir());
    if (fromOs) return fromOs;
  } catch {
    // os.homedir() throws when the passwd entry is missing; fall through.
  }
  return cwd();
}

/** Joins a file name onto a home directory using the separator rules of `platform`. */
export function homeFile(fileName: string, sources: HomeDirSources = {}): string {
  const platform = sources.platform ?? process.platform;
  const join = platform === 'win32' ? win32.join : posix.join;
  return join(resolveHomeDir(sources), fileName);
}
