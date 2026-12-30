import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

function readPackageVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, '..', 'package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof raw.version === 'string' ? raw.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export const PACKAGE_VERSION: string = readPackageVersion();
