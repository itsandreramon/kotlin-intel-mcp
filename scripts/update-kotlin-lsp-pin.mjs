import * as fs from 'node:fs';
import * as path from 'node:path';

const INSTALLER_PATH = path.join(process.cwd(), 'src', 'engine', 'kotlin-lsp', 'installer.ts');
const GITHUB_API_URL = 'https://api.github.com/repos/Kotlin/kotlin-lsp/releases/latest';
const ALLOWED_GITHUB_HOSTS = ['api.github.com'];
const ALLOWED_JETBRAINS_HOSTS = ['download.jetbrains.com', 'download-cdn.jetbrains.com'];
const REQUEST_TIMEOUT_MS = 30_000;

const TARGETS = [
  ['darwin/arm64', (v) => `kotlin-server-${v}-aarch64.sit`],
  ['darwin/x64', (v) => `kotlin-server-${v}.sit`],
  ['linux/arm64', (v) => `kotlin-server-${v}-aarch64.tar.gz`],
  ['linux/x64', (v) => `kotlin-server-${v}.tar.gz`],
  ['win32/arm64', (v) => `kotlin-server-${v}-aarch64.win.zip`],
  ['win32/x64', (v) => `kotlin-server-${v}.win.zip`],
];

function parseArgs(argv) {
  let checkOnly = false;
  let minAgeDays = 3;
  let githubOutput = undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--min-age-days') {
      const next = Number.parseFloat(argv[i + 1] ?? '');
      if (!Number.isFinite(next) || next < 0) {
        throw new Error(`Invalid --min-age-days value: ${argv[i + 1]}`);
      }
      minAgeDays = next;
      i += 1;
    } else if (arg === '--github-output') {
      githubOutput = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { checkOnly, minAgeDays, githubOutput };
}

function assertAllowedUrl(rawUrl, allowedHosts) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing URL with credentials: ${rawUrl}`);
  }
  if (!allowedHosts.includes(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing untrusted host '${parsed.hostname}' in ${rawUrl}`);
  }
}

function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
}

function isNewerSemver(candidate, current) {
  const a = parseSemver(candidate);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function writeGithubOutputs(filePath, outputs) {
  if (!filePath) return;
  const lines = Object.entries(outputs).map(([k, v]) => {
    if (!/^[A-Za-z0-9_]+$/.test(k)) {
      throw new Error(`Invalid GITHUB_OUTPUT key: ${k}`);
    }
    const text = String(v);
    if (/[\r\n\0]/.test(text)) {
      throw new Error(`Refusing multiline/control value for GITHUB_OUTPUT key '${k}'`);
    }
    return `${k}=${text}`;
  });
  fs.appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function sanitizeIsoTimestamp(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(trimmed) ? trimmed : '';
}

function sanitizeReleaseUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'github.com' &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname.startsWith('/Kotlin/kotlin-lsp/releases/')
    ) {
      return parsed.href;
    }
  } catch {
    // Fall through to empty string.
  }
  return '';
}

async function fetchLatestRelease() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'kotlin-intel-mcp-updater',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const response = await fetch(GITHUB_API_URL, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`GitHub API returned HTTP ${response.status}`);
  }
  assertAllowedUrl(response.url || GITHUB_API_URL, ALLOWED_GITHUB_HOSTS);
  const data = await response.json();
  const rawTag = String(data.tag_name || data.name || '').trim();
  const match = /(?:^|\/)v?(\d+\.\d+\.\d+)$/.exec(rawTag);
  if (!match?.[1]) {
    throw new Error(`Unexpected release tag format: ${rawTag}`);
  }
  return {
    version: match[1],
    tag: rawTag,
    publishedAt: sanitizeIsoTimestamp(data.published_at),
    htmlUrl: sanitizeReleaseUrl(data.html_url),
  };
}

async function fetchChecksums(version) {
  const base = `https://download.jetbrains.com/language-server/kotlin-server/${version}`;
  const checksums = {};

  for (const [platformKey, fileNameFn] of TARGETS) {
    const fileName = fileNameFn(version);
    const url = `${base}/${fileName}.sha256`;
    assertAllowedUrl(url, ALLOWED_JETBRAINS_HOSTS);
    const response = await fetch(url, {
      headers: { 'User-Agent': 'kotlin-intel-mcp-updater' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${url} (HTTP ${response.status})`);
    }
    assertAllowedUrl(response.url || url, ALLOWED_JETBRAINS_HOSTS);
    const body = (await response.text()).trim();
    const hash = body.split(/\s+/)[0]?.toLowerCase();
    if (!hash || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error(`Invalid SHA-256 response from ${url}: '${body}'`);
    }
    checksums[platformKey] = hash;
  }

  return checksums;
}

async function main() {
  const { checkOnly, minAgeDays, githubOutput } = parseArgs(process.argv.slice(2));
  const source = fs.readFileSync(INSTALLER_PATH, 'utf8');

  const currentVersionMatch = /export const PINNED_KOTLIN_LSP_VERSION = '(\d+\.\d+\.\d+)';/.exec(
    source,
  );
  if (!currentVersionMatch?.[1]) {
    throw new Error(`Could not find PINNED_KOTLIN_LSP_VERSION in ${INSTALLER_PATH}`);
  }
  const currentVersion = currentVersionMatch[1];

  const latest = await fetchLatestRelease();
  console.log(
    `Pinned kotlin-lsp: ${currentVersion}; latest upstream: ${latest.version} (published ${latest.publishedAt || 'unknown'})`,
  );

  if (!isNewerSemver(latest.version, currentVersion)) {
    console.log('Already up to date.');
    writeGithubOutputs(githubOutput, {
      updated: 'false',
      old_version: currentVersion,
      new_version: latest.version,
    });
    return;
  }

  if (minAgeDays > 0 && latest.publishedAt) {
    const ageMs = Date.now() - Date.parse(latest.publishedAt);
    const minAgeMs = minAgeDays * 24 * 60 * 60 * 1000;
    if (Number.isFinite(ageMs) && ageMs < minAgeMs) {
      const remainingHours = Math.ceil((minAgeMs - ageMs) / (60 * 60 * 1000));
      console.log(
        `Skipping ${latest.version}: release is within the ${minAgeDays}-day cooldown (${remainingHours}h remaining).`,
      );
      writeGithubOutputs(githubOutput, {
        updated: 'false',
        old_version: currentVersion,
        new_version: latest.version,
      });
      return;
    }
  }

  const checksums = await fetchChecksums(latest.version);
  console.log(`Fetched and validated all ${Object.keys(checksums).length} JetBrains SHA-256 checksums for ${latest.version}.`);

  if (checkOnly) {
    console.log(JSON.stringify({ currentVersion, latest, checksums }, null, 2));
    writeGithubOutputs(githubOutput, {
      updated: 'false',
      old_version: currentVersion,
      new_version: latest.version,
    });
    return;
  }

  const mapEntries = TARGETS.map(
    ([key]) => `  '${key}': '${checksums[key]}',`,
  ).join('\n');

  const updatedSource = source
    .replace(
      /export const PINNED_KOTLIN_LSP_VERSION = '\d+\.\d+\.\d+';/,
      `export const PINNED_KOTLIN_LSP_VERSION = '${latest.version}';`,
    )
    .replace(
      /export const PINNED_KOTLIN_LSP_SHA256: Readonly<Record<string, string>> = \{[\s\S]*?\};/,
      `export const PINNED_KOTLIN_LSP_SHA256: Readonly<Record<string, string>> = {\n${mapEntries}\n};`,
    );

  if (updatedSource === source) {
    throw new Error('Failed to apply version/checksum replacement to installer.ts');
  }

  fs.writeFileSync(INSTALLER_PATH, updatedSource, 'utf8');
  console.log(`Updated ${INSTALLER_PATH} from ${currentVersion} -> ${latest.version}`);

  writeGithubOutputs(githubOutput, {
    updated: 'true',
    old_version: currentVersion,
    new_version: latest.version,
    release_url: latest.htmlUrl,
    published_at: latest.publishedAt,
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
