import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSpawnSpec,
  compareSemverDesc,
  formatDurationArg,
  resolveKotlinLspBinary,
} from '../../src/engine/kotlin-lsp/binary.js';
import { applyTextEdits } from '../../src/engine/kotlin-lsp/engine.js';
import { resolvePlatformArchive, verifySha256 } from '../../src/engine/kotlin-lsp/installer.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('binary spawn spec & installer helpers', () => {
  it('uses lsp-router with --idle-timeout when preferred and present', () => {
    const spec = buildSpawnSpec(
      {
        launcherPath: '/opt/kotlin-lsp/bin/intellij-server',
        routerPath: '/opt/kotlin-lsp/bin/lsp-router',
        source: 'path',
      },
      { preferRouter: true, idleTimeoutMs: 20 * 60_000 },
    );

    expect(spec.usingRouter).toBe(true);
    expect(spec.command).toBe('/opt/kotlin-lsp/bin/lsp-router');
    expect(spec.args).toEqual([
      '--server-launcher',
      '/opt/kotlin-lsp/bin/intellij-server',
      '--idle-timeout',
      '20m',
    ]);
  });

  it('falls back to --stdio when router is absent or disabled', () => {
    const spec = buildSpawnSpec(
      { launcherPath: '/opt/kotlin-lsp/bin/intellij-server', source: 'explicit' },
      { preferRouter: true },
    );

    expect(spec.usingRouter).toBe(false);
    expect(spec.command).toBe('/opt/kotlin-lsp/bin/intellij-server');
    expect(spec.args).toEqual(['--stdio']);
  });

  it('formats duration arguments cleanly', () => {
    expect(formatDurationArg(10_000)).toBe('10s');
    expect(formatDurationArg(5 * 60_000)).toBe('5m');
    expect(formatDurationArg(2 * 3600_000)).toBe('2h');
  });

  it('sorts cached kotlin-lsp versions numerically rather than lexicographically', () => {
    expect(['271.900.0', '271.6135.0', '271.10200.0', '261.99999.0'].sort(compareSemverDesc)).toEqual([
      '271.10200.0',
      '271.6135.0',
      '271.900.0',
      '261.99999.0',
    ]);

    const cacheDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kt-ver-')));
    tempDirs.push(cacheDir);
    const exeName = process.platform === 'win32' ? 'intellij-server.exe' : 'intellij-server';
    for (const ver of ['271.900.0', '271.6135.0', '271.10200.0']) {
      const binDir = path.join(cacheDir, 'kotlin-lsp', ver, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, exeName), '');
    }

    const resolved = resolveKotlinLspBinary({ cacheDir, env: { PATH: '' } });
    expect(resolved?.source).toBe('managed-cache');
    expect(resolved?.launcherPath).toContain(path.join('kotlin-lsp', '271.10200.0', 'bin'));
  });

  it('resolves platform download archive URLs and verifies SHA-256', () => {
    const macArm = resolvePlatformArchive('271.6135.0', 'darwin', 'arm64');
    expect(macArm.fileName).toBe('kotlin-server-271.6135.0-aarch64.sit');
    expect(macArm.kind).toBe('zip');

    const payload = Buffer.from('kotlin-lsp-payload', 'utf8');
    const hash = crypto.createHash('sha256').update(payload).digest('hex');
    expect(() => verifySha256(payload, `${hash}  ${macArm.fileName}\n`, macArm.fileName)).not.toThrow();
    expect(() => verifySha256(payload, `${'0'.repeat(64)}  ${macArm.fileName}`, macArm.fileName)).toThrow(/mismatch/);
  });
});

describe('applyTextEdits', () => {
  it('applies multiple edits bottom-up without offset drift', () => {
    const input = 'val a = 1\nval b = 2\nval c = 3\n';
    const updated = applyTextEdits(input, [
      { range: { start: { line: 0, character: 8 }, end: { line: 0, character: 9 } }, newText: '100' },
      { range: { start: { line: 2, character: 4 }, end: { line: 2, character: 5 } }, newText: 'count' },
    ]);
    expect(updated).toBe('val a = 100\nval b = 2\nval count = 3\n');
  });
});
