import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ResolvedLspBinary {
  /** Real path to the `intellij-server` (or `kotlin-lsp`) launcher executable. */
  readonly launcherPath: string;
  /** Real path to sibling `lsp-router` binary when present (enables shared multi-client daemon). */
  readonly routerPath?: string;
  readonly source: 'explicit' | 'path' | 'managed-cache';
}

export interface SpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly usingRouter: boolean;
}

export function resolveKotlinLspBinary(options: {
  readonly configuredPath?: string;
  readonly cacheDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): ResolvedLspBinary | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  if (options.configuredPath) {
    const resolved = inspectLauncher(options.configuredPath, platform);
    if (resolved) return { ...resolved, source: 'explicit' };
  }

  const fromPath = findExecutableOnPath(['kotlin-lsp', 'intellij-server'], env, platform);
  if (fromPath) {
    const resolved = inspectLauncher(fromPath, platform);
    if (resolved) return { ...resolved, source: 'path' };
  }

  const fromCache = findLatestCachedLauncher(options.cacheDir, platform);
  if (fromCache) {
    const resolved = inspectLauncher(fromCache, platform);
    if (resolved) return { ...resolved, source: 'managed-cache' };
  }

  return undefined;
}

export function buildSpawnSpec(
  binary: ResolvedLspBinary,
  options: {
    readonly preferRouter: boolean;
    readonly idleTimeoutMs?: number;
    readonly serverArgs?: readonly string[];
  },
): SpawnSpec {
  const serverArgs = options.serverArgs ?? [];
  if (options.preferRouter && binary.routerPath) {
    const routerArgs: string[] = ['--server-launcher', binary.launcherPath];
    if (options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0) {
      routerArgs.push('--idle-timeout', formatDurationArg(options.idleTimeoutMs));
    }
    if (serverArgs.length > 0) {
      routerArgs.push('--', ...serverArgs);
    }
    return {
      command: binary.routerPath,
      args: routerArgs,
      usingRouter: true,
    };
  }

  return {
    command: binary.launcherPath,
    args: ['--stdio', ...serverArgs],
    usingRouter: false,
  };
}

export function formatDurationArg(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1_000));
  if (totalSeconds % 3600 === 0) return `${totalSeconds / 3600}h`;
  if (totalSeconds % 60 === 0) return `${totalSeconds / 60}m`;
  return `${totalSeconds}s`;
}

function inspectLauncher(
  candidatePath: string,
  platform: NodeJS.Platform,
): Omit<ResolvedLspBinary, 'source'> | undefined {
  if (!fs.existsSync(candidatePath)) return undefined;

  let realLauncher: string;
  try {
    realLauncher = fs.realpathSync.native(candidatePath);
  } catch {
    realLauncher = path.resolve(candidatePath);
  }

  if (!fs.existsSync(realLauncher)) return undefined;

  const routerName = platform === 'win32' ? 'lsp-router.exe' : 'lsp-router';
  const siblingRouter = path.join(path.dirname(realLauncher), routerName);
  const routerPath = fs.existsSync(siblingRouter) ? siblingRouter : undefined;

  return {
    launcherPath: realLauncher,
    ...(routerPath ? { routerPath } : {}),
  };
}

function findExecutableOnPath(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const pathEnv = env['PATH'] ?? '';
  const suffixes = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      for (const suffix of suffixes) {
        const candidate = path.join(dir, `${name}${suffix}`);
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

export function compareSemverDesc(a: string, b: string): number {
  const partsA = parseSemverTuple(a);
  const partsB = parseSemverTuple(b);
  if (partsA && partsB) {
    for (let index = 0; index < 3; index += 1) {
      const diff = partsB[index]! - partsA[index]!;
      if (diff !== 0) return diff;
    }
    return 0;
  }
  if (partsA && !partsB) return -1;
  if (!partsA && partsB) return 1;
  return b.localeCompare(a);
}

function parseSemverTuple(value: string): readonly [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
}

function findLatestCachedLauncher(
  cacheDir: string,
  platform: NodeJS.Platform,
): string | undefined {
  const serversRoot = path.join(cacheDir, 'kotlin-lsp');
  if (!fs.existsSync(serversRoot)) return undefined;

  let versions: string[];
  try {
    versions = fs
      .readdirSync(serversRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareSemverDesc);
  } catch {
    return undefined;
  }

  const exeName = platform === 'win32' ? 'intellij-server.exe' : 'intellij-server';
  for (const version of versions) {
    const candidate = path.join(serversRoot, version, 'bin', exeName);
    if (fs.existsSync(candidate)) return candidate;
  }

  return undefined;
}
