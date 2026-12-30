import * as fs from 'node:fs';
import * as path from 'node:path';

const OSV_BATCH_URL = 'https://api.osv.dev/v1/querybatch';
const TIMEOUT_MS = 20_000;
const BATCH_SIZE = 100;

function extractPackageName(pkgKey) {
  const parts = pkgKey.split('node_modules/');
  return parts[parts.length - 1];
}

async function queryBatch(items) {
  const response = await fetch(OSV_BATCH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'kotlin-intel-mcp-osv-check',
    },
    body: JSON.stringify({
      queries: items.map((item) => ({
        package: { name: item.name, ecosystem: 'npm' },
        version: item.version,
      })),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`OSV API returned HTTP ${response.status}`);
  }
  const finalUrl = new URL(response.url || OSV_BATCH_URL);
  if (finalUrl.protocol !== 'https:' || finalUrl.hostname !== 'api.osv.dev') {
    throw new Error(`Unexpected OSV redirect host: ${finalUrl.href}`);
  }
  return response.json();
}

async function main() {
  const lockPath = path.join(process.cwd(), 'npm-shrinkwrap.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));

  const seen = new Map();
  for (const [pkgKey, meta] of Object.entries(lock.packages ?? {})) {
    if (!pkgKey || typeof meta.version !== 'string') continue;
    const name = extractPackageName(pkgKey);
    const id = `${name}@${meta.version}`;
    const existing = seen.get(id);
    // If a package appears as both dev and prod, treat it as prod (stricter).
    const dev = existing ? existing.dev && Boolean(meta.dev) : Boolean(meta.dev);
    seen.set(id, { name, version: meta.version, dev });
  }

  const packages = [...seen.values()];
  const findings = [];

  for (let offset = 0; offset < packages.length; offset += BATCH_SIZE) {
    const chunk = packages.slice(offset, offset + BATCH_SIZE);
    const data = await queryBatch(chunk);
    const results = Array.isArray(data.results) ? data.results : [];

    for (let i = 0; i < chunk.length; i += 1) {
      const pkg = chunk[i];
      const vulns = Array.isArray(results[i]?.vulns) ? results[i].vulns : [];
      for (const vuln of vulns) {
        const vulnId = String(vuln.id ?? 'UNKNOWN');
        const isMalicious = vulnId.startsWith('MAL-');
        if (isMalicious || !pkg.dev) {
          findings.push({
            package: `${pkg.name}@${pkg.version}`,
            scope: pkg.dev ? 'dev' : 'runtime',
            id: vulnId,
            malicious: isMalicious,
          });
        }
      }
    }
  }

  if (findings.length > 0) {
    console.error(`ERROR: OSV check found ${findings.length} blocking advisory(ies):`);
    for (const f of findings) {
      console.error(
        `  - ${f.package} (${f.scope}): ${f.id}${f.malicious ? ' [MALICIOUS PACKAGE]' : ''}`,
      );
    }
    process.exit(1);
  }

  console.log(
    `OK: OSV check passed (${packages.length} unique npm packages scanned against api.osv.dev; 0 MAL-* advisories, 0 runtime vulnerabilities).`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
