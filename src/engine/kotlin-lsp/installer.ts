import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveKotlinLspBinary, type ResolvedLspBinary } from './binary.js';

interface GithubReleaseResponse {
  readonly tag_name: string;
  readonly name?: string;
}

export interface InstallProgress {
  readonly stage: 'checking' | 'downloading' | 'verifying' | 'extracting' | 'ready';
  readonly message: string;
}

export async function ensureKotlinLspInstalled(options: {
  readonly configuredPath?: string;
  readonly cacheDir: string;
  readonly autoDownload: boolean;
  readonly forceUpdate?: boolean;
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

  options.onProgress?.({
    stage: 'checking',
    message: 'Querying latest Kotlin/kotlin-lsp release metadata',
  });

  const version = await fetchLatestReleaseVersion();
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kotlin-lsp-install-'));

  try {
    const archiveFile = path.join(tmpDir, asset.fileName);
    options.onProgress?.({
      stage: 'downloading',
      message: `Downloading ${asset.url}`,
    });

    const [archiveBytes, expectedSha256] = await Promise.all([
      downloadBytes(asset.url),
      downloadText(asset.sha256Url),
    ]);

    options.onProgress?.({
      stage: 'verifying',
      message: 'Verifying SHA-256 checksum',
    });
    verifySha256(archiveBytes, expectedSha256, asset.fileName);

    fs.writeFileSync(archiveFile, archiveBytes);

    options.onProgress?.({
      stage: 'extracting',
      message: `Extracting kotlin-lsp ${version} into ${targetDir}`,
    });

    const unpackDir = path.join(tmpDir, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    extractArchive(archiveFile, unpackDir, asset.kind);

    const extractedRoot = locateExtractedServerRoot(unpackDir, exeName);
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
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
      throw new Error(`Extracted kotlin-lsp ${version}, but launcher not found at ${expectedLauncher}`);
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

const METADATA_TIMEOUT_MS = 30_000;
const ARCHIVE_TIMEOUT_MS = 300_000;

async function fetchLatestReleaseVersion(): Promise<string> {
  const response = await fetch('https://api.github.com/repos/Kotlin/kotlin-lsp/releases/latest', {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'kotlin-intel-mcp',
    },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch latest kotlin-lsp release (HTTP ${response.status})`);
  }
  assertHttpsUrl(response.url);
  const data = (await response.json()) as GithubReleaseResponse;
  const raw = data.tag_name || data.name || '';
  const match = /(?:^|\/)v?(\d+\.\d+\.\d+)$/.exec(raw.trim());
  if (!match?.[1]) {
    throw new Error(`Unexpected kotlin-lsp release tag format: ${raw}`);
  }
  return match[1];
}

async function downloadBytes(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'kotlin-intel-mcp' },
    signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to download ${url} (HTTP ${response.status})`);
  }
  assertHttpsUrl(response.url);
  return Buffer.from(await response.arrayBuffer());
}

async function downloadText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'kotlin-intel-mcp' },
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to download checksum ${url} (HTTP ${response.status})`);
  }
  assertHttpsUrl(response.url);
  return response.text();
}

function assertHttpsUrl(url: string): void {
  if (url && !url.startsWith('https://')) {
    throw new Error(`Refusing non-HTTPS download URL: ${url}`);
  }
}

export function verifySha256(bytes: Buffer, expectedText: string, fileName: string): void {
  const expected = expectedText.trim().split(/\s+/)[0]?.toLowerCase();
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error(`Invalid SHA-256 checksum document for ${fileName}`);
  }
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new Error(
      `SHA-256 mismatch for ${fileName}: expected ${expected}, got ${actual}`,
    );
  }
}

function extractArchive(archiveFile: string, destDir: string, kind: 'zip' | 'tar.gz'): void {
  const canonicalDest = fs.realpathSync.native(destDir);
  if (kind === 'tar.gz') {
    const entries = execFileSync('tar', ['-tzf', archiveFile], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);
    assertSafeArchiveEntries(entries, canonicalDest);
    execFileSync('tar', ['-xzf', archiveFile, '-C', destDir], { stdio: 'pipe' });
  } else {
    const entries = execFileSync('unzip', ['-Z1', archiveFile], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);
    assertSafeArchiveEntries(entries, canonicalDest);
    execFileSync('unzip', ['-q', archiveFile, '-d', destDir], { stdio: 'pipe' });
  }
  assertNoEscapingSymlinks(canonicalDest);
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
          throw new Error(`Unsafe symlink in archive pointing outside destination: ${entry.name} -> ${linkTarget}`);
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
