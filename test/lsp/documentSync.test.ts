import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { LspConnection } from '../../src/lsp/connection.js';
import { DiskDocumentSync } from '../../src/lsp/documentSync.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-intel-sync-'));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('DiskDocumentSync', () => {
  it('emits didOpen, skips unchanged content, emits didChange on edit, and didClose on delete', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'Sample.kt');
    fs.writeFileSync(file, 'val x = 1\n', 'utf8');

    const inbound = new PassThrough();
    const outbound = new PassThrough();
    const sent: Array<Record<string, unknown>> = [];
    let buf = Buffer.alloc(0);
    outbound.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) break;
        const len = Number.parseInt(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, idx).toString('ascii'))![1]!, 10);
        if (buf.length < idx + 4 + len) break;
        sent.push(JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8')) as Record<string, unknown>);
        buf = buf.subarray(idx + 4 + len);
      }
    });

    const conn = new LspConnection(inbound, outbound);
    const sync = new DiskDocumentSync(conn);

    const first = sync.ensureSynced(file);
    expect(first.version).toBe(1);
    expect(first.changed).toBe(true);
    expect(sent.at(-1)?.['method']).toBe('textDocument/didOpen');

    // Unchanged fast-path
    const second = sync.ensureSynced(file);
    expect(second.changed).toBe(false);
    expect(sent).toHaveLength(1);

    // Touch mtime without changing content -> SHA-1 dedup skips didChange
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(file, future, future);
    const third = sync.ensureSynced(file);
    expect(third.changed).toBe(false);
    expect(sent).toHaveLength(1);

    // Modify content -> emits didChange version 2
    fs.writeFileSync(file, 'val x = 2\n', 'utf8');
    const future2 = new Date(Date.now() + 10_000);
    fs.utimesSync(file, future2, future2);
    const fourth = sync.ensureSynced(file);
    expect(fourth.changed).toBe(true);
    expect(fourth.version).toBe(2);
    expect(sent.at(-1)?.['method']).toBe('textDocument/didChange');

    // Delete file -> syncAllOpenDocuments emits didClose
    fs.rmSync(file);
    expect(sync.syncAllOpenDocuments()).toBe(1);
    expect(sent.at(-1)?.['method']).toBe('textDocument/didClose');

    conn.close();
  });

  it('detects modified and newly added Gradle build files', () => {
    const dir = makeTempDir();
    const buildFile = path.join(dir, 'build.gradle.kts');
    fs.writeFileSync(buildFile, 'plugins {}\n', 'utf8');

    const conn = new LspConnection(new PassThrough(), new PassThrough());
    const sync = new DiskDocumentSync(conn);
    sync.snapshotBuildFiles(dir);

    expect(sync.detectChangedBuildFiles(dir)).toEqual([]);

    const catalog = path.join(dir, 'gradle', 'libs.versions.toml');
    fs.mkdirSync(path.dirname(catalog), { recursive: true });
    fs.writeFileSync(catalog, '[versions]\nkotlin = "2.5.20"\n', 'utf8');

    expect(sync.detectChangedBuildFiles(dir)).toEqual([catalog]);
    expect(sync.detectChangedBuildFiles(dir)).toEqual([]);
    conn.close();
  });

  it('syncIfOpen ignores closed files and pushes didChange or didClose for open files', () => {
    const dir = makeTempDir();
    const openFile = path.join(dir, 'Open.kt');
    const closedFile = path.join(dir, 'Closed.kt');
    fs.writeFileSync(openFile, 'val a = 1\n', 'utf8');
    fs.writeFileSync(closedFile, 'val b = 1\n', 'utf8');

    const inbound = new PassThrough();
    const outbound = new PassThrough();
    const sent: Array<Record<string, unknown>> = [];
    let buf = Buffer.alloc(0);
    outbound.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) break;
        const len = Number.parseInt(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, idx).toString('ascii'))![1]!, 10);
        if (buf.length < idx + 4 + len) break;
        sent.push(JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8')) as Record<string, unknown>);
        buf = buf.subarray(idx + 4 + len);
      }
    });

    const conn = new LspConnection(inbound, outbound);
    const sync = new DiskDocumentSync(conn);

    // Closed file is a no-op
    expect(sync.syncIfOpen(closedFile)).toBe(false);
    expect(sent).toHaveLength(0);

    // Open one file
    sync.ensureSynced(openFile);
    expect(sent).toHaveLength(1);
    expect(sent.at(-1)?.['method']).toBe('textDocument/didOpen');

    // Unchanged open file is a no-op
    expect(sync.syncIfOpen(openFile)).toBe(false);
    expect(sent).toHaveLength(1);

    // Modified open file sends didChange
    fs.writeFileSync(openFile, 'val a = 2\n', 'utf8');
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(openFile, future, future);
    expect(sync.syncIfOpen(openFile)).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent.at(-1)?.['method']).toBe('textDocument/didChange');

    // Deleted open file sends didClose and removes it from tracking
    fs.rmSync(openFile);
    expect(sync.syncIfOpen(openFile)).toBe(true);
    expect(sent).toHaveLength(3);
    expect(sent.at(-1)?.['method']).toBe('textDocument/didClose');
    expect(sync.syncIfOpen(openFile)).toBe(false);

    conn.close();
  });
});
