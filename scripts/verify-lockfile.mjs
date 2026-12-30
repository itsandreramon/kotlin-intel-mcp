import * as fs from 'node:fs';
import * as path from 'node:path';

const rootDir = process.cwd();
const lockPath = path.join(rootDir, 'npm-shrinkwrap.json');
const pkgPath = path.join(rootDir, 'package.json');

if (!fs.existsSync(lockPath)) {
  console.error('ERROR: npm-shrinkwrap.json is missing.');
  process.exit(1);
}

if (fs.existsSync(path.join(rootDir, 'package-lock.json'))) {
  console.error('ERROR: Remove redundant package-lock.json; use npm-shrinkwrap.json as single source of truth.');
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));

if (lock.lockfileVersion !== 3) {
  console.error(`ERROR: Expected lockfileVersion 3, got ${lock.lockfileVersion}`);
  process.exit(1);
}

const rootEntry = lock.packages?.[''];
if (!rootEntry) {
  console.error('ERROR: Missing root package entry in npm-shrinkwrap.json');
  process.exit(1);
}

if (lock.version !== pkg.version || rootEntry.version !== pkg.version) {
  console.error(
    `ERROR: Version mismatch between package.json (${pkg.version}) and npm-shrinkwrap.json (${lock.version} / ${rootEntry.version})`,
  );
  process.exit(1);
}

if (JSON.stringify(rootEntry.bin) !== JSON.stringify(pkg.bin)) {
  console.error(
    `ERROR: Root bin mismatch between package.json (${JSON.stringify(pkg.bin)}) and npm-shrinkwrap.json (${JSON.stringify(rootEntry.bin)})`,
  );
  process.exit(1);
}

for (const group of ['dependencies', 'devDependencies']) {
  for (const [name, spec] of Object.entries(pkg[group] ?? {})) {
    if (typeof spec !== 'string' || /^[\^~><*]/.test(spec)) {
      console.error(`ERROR: Non-exact version specifier in ${group}: ${name}@${spec}`);
      process.exit(1);
    }
  }
}

const entries = Object.entries(lock.packages ?? {}).filter(([key]) => key !== '');
if (entries.length === 0) {
  console.error('ERROR: No locked packages found in npm-shrinkwrap.json');
  process.exit(1);
}

const errors = [];
let prodCount = 0;

for (const [pkgKey, meta] of entries) {
  if (!meta.dev) prodCount += 1;

  if (typeof meta.resolved !== 'string' || !meta.resolved.startsWith('https://registry.npmjs.org/')) {
    errors.push(`${pkgKey}: untrusted resolved URL '${meta.resolved}'`);
  }
  if (typeof meta.integrity !== 'string' || !meta.integrity.startsWith('sha512-')) {
    errors.push(`${pkgKey}: missing SHA-512 integrity hash`);
  }
  if (!meta.dev && meta.hasInstallScript) {
    errors.push(`${pkgKey}: production dependency declares an install script`);
  }
}

if (errors.length > 0) {
  console.error(`ERROR: Lockfile verification failed (${errors.length} issue(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `OK: npm-shrinkwrap.json verified (${entries.length} total packages, ${prodCount} runtime packages, 100% SHA-512 + registry.npmjs.org, 0 prod install scripts).`,
);
