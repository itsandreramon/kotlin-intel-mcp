import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  compareSemverDesc,
  resolveKotlinLspBinary,
  type ResolvedLspBinary,
} from './binary.js';

interface GithubReleaseResponse {
  readonly tag_name: string;
  readonly name?: string;
}

export interface InstallProgress {
  readonly stage: 'checking' | 'downloading' | 'verifying' | 'extracting' | 'ready';
  readonly message: string;
}

/**
 * Known-good JetBrains `kotlin-lsp` release used for automatic installation, paired with
 * hardcoded per-platform SHA-256 checksums verified against JetBrains official `.sha256` files.
 */
export const PINNED_KOTLIN_LSP_VERSION = '271.6135.0';

export const PINNED_KOTLIN_LSP_SHA256: Readonly<Record<string, string>> = {
  'darwin/arm64': '12292300886d9c796b7fa85aebf9d20ad48817777f5e236c287f0a3bb092cb9e',
  'darwin/x64': 'cce783ac0fc597393cbe50b5fc932be447ce08416f7e128ab966d55b3bf9cc5f',
  'linux/arm64': '275753f169c46c596d09caae44858077b625a57e164ddea5273441b7fd783353',
  'linux/x64': 'e0407b58bd94622dad6ceb8752cb146b970fdaa12ee6ea8d34d36a1b1f9fd08d',
  'win32/arm64': '22b2c3b8dd9138a012c5ffdf252f8d867dd0e08d4e3c9b36f04f2a5a7be13f9b',
  'win32/x64': '2f64aa45b87fc5defde63ca67c1bd63eda582a4b2c352f39901201ebc6316e0f',
};

export const ALLOWED_GITHUB_API_HOSTS = ['api.github.com'] as const;
export const ALLOWED_JETBRAINS_DOWNLOAD_HOSTS = [
  'download.jetbrains.com',
  'download-cdn.jetbrains.com',
] as const;

const METADATA_TIMEOUT_MS = 30_000;
const ARCHIVE_TIMEOUT_MS = 300_000;
const ARCHIVE_EXEC_TIMEOUT_MS = 120_000;
const ARCHIVE_LIST_MAX_BUFFER = 32 * 1024 * 1024; // 32 MiB
const MAX_METADATA_BYTES = 1024 * 1024; // 1 MiB
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024; // 1 GiB

export function getPinnedSha256(
  version: string,
  platform: NodeJS.Platform,
  arch: string,
): string | undefined {
  if (version !== PINNED_KOTLIN_LSP_VERSION) return undefined;
  return PINNED_KOTLIN_LSP_SHA256[`${platform}/${arch}`];
}

export async function checkKotlinLspUpdate(options: {
  readonly configuredPath?: string;
  readonly cacheDir: string;
}): Promise<{
  readonly installed: ResolvedLspBinary | null;
  readonly pinnedVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
}> {
  const installed =
    resolveKotlinLspBinary({
      ...(options.configuredPath ? { configuredPath: options.configuredPath } : {}),
      cacheDir: options.cacheDir,
    }) ?? null;
  const latestVersion = await fetchLatestReleaseVersion();
  return {
    installed,
    pinnedVersion: PINNED_KOTLIN_LSP_VERSION,
    latestVersion,
    updateAvailable: compareSemverDesc(latestVersion, PINNED_KOTLIN_LSP_VERSION) < 0,
  };
}

export async function ensureKotlinLspInstalled(options: {
  readonly configuredPath?: string;
  readonly cacheDir: string;
  readonly autoDownload: boolean;
  readonly forceUpdate?: boolean;
  readonly pinnedVersion?: string;
  readonly pinnedSha256?: string;
  readonly onProgress?: (progress: InstallProgress) => void;
}): Promise<ResolvedLspBinary> {
  if (!options.forceUpdate) {
    const existing = resolveKotlinLspBinary({
      ...(options.configuredPath ? { configuredPath: options.configuredPath } : {}),
      cacheDir: options.cacheDir,
    });
    if (existing) return existing;
  }

  if (!options.autoDownload && !options.forceUpdate) {
    throw new Error(
      'JetBrains kotlin-lsp was not found. Install it via `brew install JetBrains/utils/kotlin-lsp`, ' +
        'run `kotlin-intel-mcp setup`, or set KOTLIN_INTEL_LSP_PATH.',
    );
  }

  let version: string;
  if (options.pinnedVersion) {
    assertValidVersion(options.pinnedVersion);
    version = options.pinnedVersion;
    options.onProgress?.({
      stage: 'checking',
      message: `Using configured kotlin-lsp version ${version}`,
    });
  } else if (options.forceUpdate) {
    options.onProgress?.({
      stage: 'checking',
      message: 'Querying latest Kotlin/kotlin-lsp release metadata',
    });
    version = await fetchLatestReleaseVersion();
  } else {
    version = PINNED_KOTLIN_LSP_VERSION;
    options.onProgress?.({
      stage: 'checking',
      message: `Using pinned kotlin-lsp version ${version}`,
    });
  }

  const targetDir = path.join(options.cacheDir, 'kotlin-lsp', version);
  const exeName = process.platform === 'win32' ? 'intellij-server.exe' : 'intellij-server';
  const expectedLauncher = path.join(targetDir, 'bin', exeName);

  if (!options.forceUpdate && fs.existsSync(expectedLauncher)) {
    const resolved = resolveKotlinLspBinary({
      configuredPath: expectedLauncher,
      cacheDir: options.cacheDir,
    });
    if (resolved) return resolved;
  }

  const asset = resolvePlatformArchive(version, process.platform, process.arch);
  const hardcodedSha =
    options.pinnedSha256 ?? getPinnedSha256(version, process.platform, process.arch);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kotlin-lsp-install-'));

  try {
    const archiveFile = path.join(tmpDir, asset.fileName);
    options.onProgress?.({
      stage: 'downloading',
      message: `Downloading ${asset.url}`,
    });

    const [archiveBytes, expectedSha256] = hardcodedSha
      ? [await downloadBytes(asset.url), hardcodedSha]
      : await Promise.all([downloadBytes(asset.url), downloadText(asset.sha256Url)]);

    options.onProgress?.({
      stage: 'verifying',
      message: hardcodedSha
        ? 'Verifying against pinned SHA-256 checksum'
        : 'Verifying against JetBrains SHA-256 checksum',
    });
    verifySha256(archiveBytes, expectedSha256, asset.fileName);

    fs.writeFileSync(archiveFile, archiveBytes, { mode: 0o600 });

    options.onProgress?.({
      stage: 'extracting',
      message: `Extracting kotlin-lsp ${version} into ${targetDir}`,
    });

    const unpackDir = path.join(tmpDir, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true, mode: 0o700 });
    extractArchive(archiveFile, unpackDir, asset.kind);

    const extractedRoot = locateExtractedServerRoot(unpackDir, exeName);
    fs.mkdirSync(path.dirname(targetDir), { recursive: true, mode: 0o700 });
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(extractedRoot, targetDir);

    if (process.platform !== 'win32') {
      ensureBinariesExecutable(path.join(targetDir, 'bin'));
    }

    const resolved = resolveKotlinLspBinary({
      configuredPath: expectedLauncher,
      cacheDir: options.cacheDir,
    });
    if (!resolved) {
      throw new Error(
        `Extracted kotlin-lsp ${version}, but launcher not found at ${expectedLauncher}`,
      );
    }

    options.onProgress?.({
      stage: 'ready',
      message: `Installed kotlin-lsp ${version} at ${resolved.launcherPath}`,
    });
    return resolved;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function resolvePlatformArchive(
  version: string,
  platform: NodeJS.Platform,
  arch: string,
): {
  readonly fileName: string;
  readonly url: string;
  readonly sha256Url: string;
  readonly kind: 'zip' | 'tar.gz';
} {
  assertValidVersion(version);
  const base = `https://download.jetbrains.com/language-server/kotlin-server/${version}`;
  let fileName: string;
  let kind: 'zip' | 'tar.gz' = 'zip';

  if (platform === 'darwin') {
    fileName =
      arch === 'arm64'
        ? `kotlin-server-${version}-aarch64.sit`
        : `kotlin-server-${version}.sit`;
    kind = 'zip';
  } else if (platform === 'linux') {
    fileName =
      arch === 'arm64'
        ? `kotlin-server-${version}-aarch64.tar.gz`
        : `kotlin-server-${version}.tar.gz`;
    kind = 'tar.gz';
  } else if (platform === 'win32') {
    fileName =
      arch === 'arm64'
        ? `kotlin-server-${version}-aarch64.win.zip`
        : `kotlin-server-${version}.win.zip`;
    kind = 'zip';
  } else {
    throw new Error(`Unsupported platform for automatic kotlin-lsp download: ${platform}/${arch}`);
  }

  return {
    fileName,
    url: `${base}/${fileName}`,
    sha256Url: `${base}/${fileName}.sha256`,
    kind,
  };
}

function assertValidVersion(version: string): void {
  if (!/^\d+\.\d+\.\d+$/.test(version.trim())) {
    throw new Error(`Invalid kotlin-lsp version format: '${version}' (expected X.Y.Z)`);
  }
}

async function fetchLatestReleaseVersion(): Promise<string> {
  const url = 'https://api.github.com/repos/Kotlin/kotlin-lsp/releases/latest';
  const response = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'kotlin-intel-mcp',
    },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch latest kotlin-lsp release (HTTP ${response.status})`);
  }
  assertAllowedDownloadUrl(response.url || url, ALLOWED_GITHUB_API_HOSTS);
  const body = await readResponseBounded(response, MAX_METADATA_BYTES, url);
  const data = JSON.parse(body.toString('utf8')) as GithubReleaseResponse;
  const raw = data.tag_name || data.name || '';
  const match = /(?:^|\/)v?(\d+\.\d+\.\d+)$/.exec(raw.trim());
  if (!match?.[1]) {
    throw new Error(`Unexpected kotlin-lsp release tag format: ${raw}`);
  }
  return match[1];
}

async function downloadBytes(url: string): Promise<Buffer> {
  assertAllowedDownloadUrl(url, ALLOWED_JETBRAINS_DOWNLOAD_HOSTS);
  const response = await fetch(url, {
    headers: { 'User-Agent': 'kotlin-intel-mcp' },
    signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to download ${url} (HTTP ${response.status})`);
  }
  assertAllowedDownloadUrl(response.url || url, ALLOWED_JETBRAINS_DOWNLOAD_HOSTS);
  return readResponseBounded(response, MAX_ARCHIVE_BYTES, url);
}

async function downloadText(url: string): Promise<string> {
  assertAllowedDownloadUrl(url, ALLOWED_JETBRAINS_DOWNLOAD_HOSTS);
  const response = await fetch(url, {
    headers: { 'User-Agent': 'kotlin-intel-mcp' },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to download checksum ${url} (HTTP ${response.status})`);
  }
  assertAllowedDownloadUrl(response.url || url, ALLOWED_JETBRAINS_DOWNLOAD_HOSTS);
  const bytes = await readResponseBounded(response, MAX_METADATA_BYTES, url);
  return bytes.toString('utf8');
}

async function readResponseBounded(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    const parsedLength = Number.parseInt(declaredLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new Error(
        `Refusing download ${label}: declared size ${parsedLength} exceeds limit of ${maxBytes} bytes`,
      );
    }
  }

  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Download ${label} exceeded size limit of ${maxBytes} bytes`);
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Download ${label} exceeded size limit of ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

export function assertAllowedDownloadUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Refusing malformed download URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS download URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing download URL with embedded credentials: ${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.includes(host)) {
    throw new Error(
      `Refusing download URL from untrusted host '${host}' (allowed: ${allowedHosts.join(', ')})`,
    );
  }
}

export function verifySha256(bytes: Buffer, expectedText: string, fileName: string): void {
  const expected = expectedText.trim().split(/\s+/)[0]?.toLowerCase();
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error(`Invalid SHA-256 checksum document for ${fileName}`);
  }
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new Error(`SHA-256 mismatch for ${fileName}: expected ${expected}, got ${actual}`);
  }
}

function extractArchive(archiveFile: string, destDir: string, kind: 'zip' | 'tar.gz'): void {
  const canonicalDest = fs.realpathSync.native(destDir);
  const listOpts = {
    encoding: 'utf8' as const,
    timeout: ARCHIVE_EXEC_TIMEOUT_MS,
    maxBuffer: ARCHIVE_LIST_MAX_BUFFER,
  };
  const extractOpts = {
    stdio: 'pipe' as const,
    timeout: ARCHIVE_EXEC_TIMEOUT_MS,
    maxBuffer: ARCHIVE_LIST_MAX_BUFFER,
  };

  if (kind === 'tar.gz') {
    const entries = execFileSync('tar', ['-tzf', archiveFile], listOpts)
      .split(/\r?\n/)
      .filter(Boolean);
    assertSafeArchiveEntries(entries, canonicalDest);
    const verboseListing = execFileSync('tar', ['-tvzf', archiveFile], listOpts)
      .split(/\r?\n/)
      .filter(Boolean);
    assertSafeTarVerboseListing(verboseListing, canonicalDest);
    execFileSync('tar', ['-xzf', archiveFile, '-C', destDir], extractOpts);
  } else {
    const entries = execFileSync('unzip', ['-Z1', archiveFile], listOpts)
      .split(/\r?\n/)
      .filter(Boolean);
    assertSafeArchiveEntries(entries, canonicalDest);
    const zipListing = execFileSync('unzip', ['-Z', archiveFile], listOpts)
      .split(/\r?\n/)
      .filter(Boolean);
    assertSafeZipVerboseListing(zipListing, entries);
    execFileSync('unzip', ['-q', archiveFile, '-d', destDir], extractOpts);
  }
  assertNoEscapingSymlinks(canonicalDest);
}

/**
 * Inspects `unzip -Z` output BEFORE extraction to reject special device/FIFO entries and
 * prevent symlink-traversal zip attacks where a symlink entry is later traversed as a parent
 * directory by another entry in the same archive.
 */
export function assertSafeZipVerboseListing(
  zipInfoLines: readonly string[],
  entryNames: readonly string[],
): void {
  const symlinkPaths: string[] = [];
  for (const line of zipInfoLines) {
    const trimmed = line.trim();
    const match = /^([bcplsLd-][rwxstST-]{9})\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(
      trimmed,
    );
    if (!match?.[1] || !match[2]) continue;
    const modeChar = match[1][0];
    const entryPath = normalizeArchiveEntryPath(match[2]);
    if (modeChar === 'b' || modeChar === 'c' || modeChar === 'p' || modeChar === 's') {
      throw new Error(`Unsafe special file in zip archive: ${entryPath}`);
    }
    if (modeChar === 'l' && entryPath.length > 0) {
      symlinkPaths.push(entryPath);
    }
  }

  const normalizedEntries = entryNames.map((entry) => ({
    raw: entry,
    normalized: normalizeArchiveEntryPath(entry),
  }));

  for (const linkPath of symlinkPaths) {
    const prefix = `${linkPath}/`;
    for (const entry of normalizedEntries) {
      if (entry.normalized.startsWith(prefix)) {
        throw new Error(
          `Unsafe zip archive writes through symlink '${linkPath}' via entry '${entry.raw}'`,
        );
      }
    }
  }
}

function normalizeArchiveEntryPath(raw: string): string {
  const posix = raw.trim().replace(/\\/g, '/');
  return path.posix.normalize(posix).replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

/**
 * Inspects `tar -tvzf` output BEFORE extraction so crafted archives cannot create a symlink
 * pointing outside `destDir` (or a device/FIFO node) and write through it during extraction.
 */
export function assertSafeTarVerboseListing(
  lines: readonly string[],
  destDir: string,
): void {
  const resolvedDest = path.resolve(destDir);
  for (const line of lines) {
    const modeChar = line[0];
    if (modeChar === 'b' || modeChar === 'c' || modeChar === 'p' || modeChar === 's') {
      throw new Error(`Unsafe special file in tar archive: ${line}`);
    }
    if (modeChar === 'l' || modeChar === 'h') {
      const arrowMatch = /\s+(\S+)\s+->\s+(.+)$/.exec(line);
      const hardlinkMatch = /\s+(\S+)\s+link to\s+(.+)$/.exec(line);
      const match = arrowMatch ?? hardlinkMatch;
      if (!match?.[1] || !match[2]) {
        throw new Error(`Unparseable link entry in tar archive: ${line}`);
      }
      const entryPath = match[1];
      const linkTarget = match[2].trim();
      if (path.isAbsolute(linkTarget)) {
        throw new Error(
          `Unsafe absolute link target in tar archive: ${entryPath} -> ${linkTarget}`,
        );
      }
      const entryDir = path.dirname(path.resolve(resolvedDest, entryPath));
      const resolvedTarget = path.resolve(entryDir, linkTarget);
      const rel = path.relative(resolvedDest, resolvedTarget);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(
          `Unsafe escaping link in tar archive: ${entryPath} -> ${linkTarget}`,
        );
      }
    }
  }
}

export function assertNoEscapingSymlinks(rootDir: string): void {
  const canonicalRoot = fs.realpathSync.native(rootDir);
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(full);
        const resolved = path.resolve(path.dirname(full), linkTarget);
        const canonicalResolved = (() => {
          try {
            return fs.realpathSync.native(resolved);
          } catch {
            return resolved;
          }
        })();
        const rel = path.relative(canonicalRoot, canonicalResolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error(
            `Unsafe symlink in archive pointing outside destination: ${entry.name} -> ${linkTarget}`,
          );
        }
      } else if (stat.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(canonicalRoot);
}

export function assertSafeArchiveEntries(entries: readonly string[], destDir: string): void {
  const resolvedDest = path.resolve(destDir);
  for (const entry of entries) {
    if (path.isAbsolute(entry)) {
      throw new Error(`Unsafe absolute path in archive: ${entry}`);
    }
    const target = path.resolve(resolvedDest, entry);
    const rel = path.relative(resolvedDest, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Unsafe path traversal in archive entry: ${entry}`);
    }
  }
}

function locateExtractedServerRoot(unpackDir: string, exeName: string): string {
  if (fs.existsSync(path.join(unpackDir, 'bin', exeName))) {
    return unpackDir;
  }
  for (const entry of fs.readdirSync(unpackDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(unpackDir, entry.name);
    if (fs.existsSync(path.join(nested, 'bin', exeName))) {
      return nested;
    }
  }
  throw new Error(`Could not locate bin/${exeName} inside unpacked kotlin-lsp archive`);
}

function ensureBinariesExecutable(binDir: string): void {
  if (!fs.existsSync(binDir)) return;
  for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    try {
      fs.chmodSync(path.join(binDir, entry.name), 0o755);
    } catch {
      // Ignore chmod failures on non-regular files.
    }
  }
}
