import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const outFile = process.argv[2] ?? 'sbom.cdx.json';
const outPath = path.resolve(process.cwd(), outFile);

const raw = execFileSync('npm', ['sbom', '--sbom-format=cyclonedx', '--omit=dev'], {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  timeout: 60_000,
});

const sbom = JSON.parse(raw);
if (sbom.bomFormat !== 'CycloneDX') {
  throw new Error(`Expected CycloneDX SBOM, got ${sbom.bomFormat}`);
}

const [major, minor] = String(sbom.specVersion ?? '0.0')
  .split('.')
  .map((part) => Number.parseInt(part, 10));
if (!Number.isFinite(major) || !Number.isFinite(minor) || major < 1 || (major === 1 && minor < 4)) {
  throw new Error(`Expected CycloneDX specVersion >= 1.4, got ${sbom.specVersion}`);
}

const components = Array.isArray(sbom.components) ? sbom.components : [];
if (components.length === 0) {
  throw new Error('Generated SBOM contains 0 runtime components');
}

const missingMeta = [];
for (const comp of components) {
  if (!comp.purl || !Array.isArray(comp.hashes) || comp.hashes.length === 0) {
    missingMeta.push(`${comp.name}@${comp.version}`);
  }
}
if (missingMeta.length > 0) {
  throw new Error(`SBOM components missing pURL or hash: ${missingMeta.join(', ')}`);
}

fs.writeFileSync(outPath, `${JSON.stringify(sbom, null, 2)}\n`, 'utf8');
console.log(
  `OK: Generated CycloneDX ${sbom.specVersion} SBOM at ${outFile} (${components.length} runtime components, 100% pURL + cryptographic hashes).`,
);
