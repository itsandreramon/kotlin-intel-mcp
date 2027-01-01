import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface BrokerConfig {
  readonly lspPath?: string;
  readonly lspVersion?: string;
  readonly lspSha256?: string;
  readonly preferRouter: boolean;
  readonly autoDownload: boolean;
  readonly maxActiveWorkspaces: number;
  readonly idleTimeoutMs: number;
  readonly importTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly downloadAdditionalArtifacts: boolean;
  readonly offline: boolean;
  readonly readOnly: boolean;
  readonly watchFiles: boolean;
  readonly auditLogPath?: string;
  readonly allowedRoots?: readonly string[];
  readonly cacheDir: string;
  readonly configDir: string;
}

interface RawConfigFile {
  lspPath?: unknown;
  lspVersion?: unknown;
  lspSha256?: unknown;
  preferRouter?: unknown;
  autoDownload?: unknown;
  maxActiveWorkspaces?: unknown;
  idleTimeoutMs?: unknown;
  importTimeoutMs?: unknown;
  requestTimeoutMs?: unknown;
  downloadAdditionalArtifacts?: unknown;
  offline?: unknown;
  readOnly?: unknown;
  watchFiles?: unknown;
  auditLogPath?: unknown;
  allowedRoots?: unknown;
  cacheDir?: unknown;
}

export function defaultConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfig = env['XDG_CONFIG_HOME']?.trim();
  if (xdgConfig) {
    return path.join(xdgConfig, 'kotlin-intel-mcp');
  }
  return path.join(os.homedir(), '.config', 'kotlin-intel-mcp');
}

export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgCache = env['XDG_CACHE_HOME']?.trim();
  if (xdgCache) {
    return path.join(xdgCache, 'kotlin-intel-mcp');
  }
  return path.join(os.homedir(), '.cache', 'kotlin-intel-mcp');
}

export function loadBrokerConfig(
  overrides: Partial<BrokerConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): BrokerConfig {
  const configDir = overrides.configDir ?? defaultConfigDir(env);
  const fileConfig = readConfigFile(path.join(configDir, 'config.json'));

  const lspPath =
    overrides.lspPath ??
    nonEmptyString(env['KOTLIN_INTEL_LSP_PATH']) ??
    nonEmptyString(fileConfig.lspPath);
  const lspVersion =
    overrides.lspVersion ??
    nonEmptyString(env['KOTLIN_INTEL_LSP_VERSION']) ??
    nonEmptyString(fileConfig.lspVersion);
  const lspSha256 =
    overrides.lspSha256 ??
    nonEmptyString(env['KOTLIN_INTEL_LSP_SHA256']) ??
    nonEmptyString(fileConfig.lspSha256);
  const auditLogPath =
    overrides.auditLogPath ??
    nonEmptyString(env['KOTLIN_INTEL_AUDIT_LOG']) ??
    nonEmptyString(fileConfig.auditLogPath);
  const allowedRoots =
    normalizeAllowedRoots(overrides.allowedRoots) ??
    parseAllowedRootsEnv(env['KOTLIN_INTEL_ALLOWED_ROOTS']) ??
    parseAllowedRootsConfig(fileConfig.allowedRoots);

  const base: BrokerConfig = {
    ...(lspPath !== undefined ? { lspPath } : {}),
    ...(lspVersion !== undefined ? { lspVersion } : {}),
    ...(lspSha256 !== undefined ? { lspSha256 } : {}),
    ...(auditLogPath !== undefined ? { auditLogPath } : {}),
    ...(allowedRoots !== undefined ? { allowedRoots } : {}),
    preferRouter:
      overrides.preferRouter ??
      parseBooleanEnv(env['KOTLIN_INTEL_PREFER_ROUTER']) ??
      booleanOrDefault(fileConfig.preferRouter, true),
    autoDownload:
      overrides.autoDownload ??
      parseBooleanEnv(env['KOTLIN_INTEL_AUTO_DOWNLOAD']) ??
      booleanOrDefault(fileConfig.autoDownload, true),
    maxActiveWorkspaces:
      overrides.maxActiveWorkspaces ??
      parsePositiveIntEnv(env['KOTLIN_INTEL_MAX_WORKSPACES']) ??
      positiveIntOrDefault(fileConfig.maxActiveWorkspaces, 3),
    idleTimeoutMs:
      overrides.idleTimeoutMs ??
      parsePositiveIntEnv(env['KOTLIN_INTEL_IDLE_TIMEOUT_MS']) ??
      positiveIntOrDefault(fileConfig.idleTimeoutMs, 20 * 60_000),
    importTimeoutMs:
      overrides.importTimeoutMs ??
      parsePositiveIntEnv(env['KOTLIN_INTEL_IMPORT_TIMEOUT_MS']) ??
      positiveIntOrDefault(fileConfig.importTimeoutMs, 180_000),
    requestTimeoutMs:
      overrides.requestTimeoutMs ??
      parsePositiveIntEnv(env['KOTLIN_INTEL_REQUEST_TIMEOUT_MS']) ??
      positiveIntOrDefault(fileConfig.requestTimeoutMs, 30_000),
    downloadAdditionalArtifacts:
      overrides.downloadAdditionalArtifacts ??
      parseBooleanEnv(env['KOTLIN_INTEL_DOWNLOAD_SOURCES']) ??
      booleanOrDefault(fileConfig.downloadAdditionalArtifacts, false),
    offline:
      overrides.offline ??
      parseBooleanEnv(env['KOTLIN_INTEL_OFFLINE']) ??
      booleanOrDefault(fileConfig.offline, false),
    readOnly:
      overrides.readOnly ??
      parseBooleanEnv(env['KOTLIN_INTEL_READ_ONLY']) ??
      booleanOrDefault(fileConfig.readOnly, false),
    watchFiles:
      overrides.watchFiles ??
      parseBooleanEnv(env['KOTLIN_INTEL_WATCH']) ??
      booleanOrDefault(fileConfig.watchFiles, true),
    cacheDir:
      overrides.cacheDir ??
      nonEmptyString(env['KOTLIN_INTEL_CACHE_DIR']) ??
      nonEmptyString(fileConfig.cacheDir) ??
      defaultCacheDir(env),
    configDir,
  };

  return base;
}

function readConfigFile(filePath: string): RawConfigFile {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as RawConfigFile) : {};
  } catch {
    return {};
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

function booleanOrDefault(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function positiveIntOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

export function parseAllowedRootsList(rawValues: readonly string[]): string[] | undefined {
  const roots: string[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        roots.push(path.resolve(trimmed));
      }
    }
  }
  return roots.length > 0 ? roots : undefined;
}

function normalizeAllowedRoots(value: readonly string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  return parseAllowedRootsList(value);
}

function parseAllowedRootsEnv(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  return parseAllowedRootsList([value]);
}

function parseAllowedRootsConfig(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === 'string');
  return parseAllowedRootsList(strings);
}
