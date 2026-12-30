import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyWorkspaceEditToDisk,
  assertDecompilableUri,
  assertWithinWorkspace,
  isSafeCacheDirToDelete,
} from '../../src/engine/kotlin-lsp/engine.js';
import {
  assertNoEscapingSymlinks,
  assertSafeArchiveEntries,
} from '../../src/engine/kotlin-lsp/installer.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('workspace edit boundary & archive security guards', () => {
  it('refuses to apply edits to files outside workspaceRoot', () => {
    const workspace = makeTempDir('kt-sec-ws-');
    const outsideDir = makeTempDir('kt-sec-out-');
    const outsideFile = path.join(outsideDir, 'Secret.kt');
    fs.writeFileSync(outsideFile, 'val secret = 1\n', 'utf8');

    expect(() =>
      applyWorkspaceEditToDisk(
        {
          changes: {
            [pathToFileURL(outsideFile).href]: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
                newText: 'var',
              },
            ],
          },
        },
        workspace,
      ),
    ).toThrow(/outside workspace root/);

    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('val secret = 1\n');
  });

  it('rejects symlink escapes pointing outside workspaceRoot', () => {
    const workspace = makeTempDir('kt-sec-ws-sym-');
    const outsideDir = makeTempDir('kt-sec-out-sym-');
    const outsideFile = path.join(outsideDir, 'Escape.kt');
    fs.writeFileSync(outsideFile, 'val x = 1\n', 'utf8');
    const linkInside = path.join(workspace, 'EscapeLink.kt');
    fs.symlinkSync(outsideFile, linkInside);

    expect(() => assertWithinWorkspace(linkInside, workspace)).toThrow(/outside workspace root/);
  });

  it('applies valid edits atomically inside workspaceRoot', () => {
    const workspace = makeTempDir('kt-sec-ok-');
    const insideFile = path.join(workspace, 'Main.kt');
    fs.writeFileSync(insideFile, 'val oldName = 1\n', 'utf8');

    const changed = applyWorkspaceEditToDisk(
      {
        changes: {
          [pathToFileURL(insideFile).href]: [
            {
              range: { start: { line: 0, character: 4 }, end: { line: 0, character: 11 } },
              newText: 'newName',
            },
          ],
        },
      },
      workspace,
    );

    expect(changed).toEqual(['Main.kt']);
    expect(fs.readFileSync(insideFile, 'utf8')).toBe('val newName = 1\n');
  });

  it('rejects zip-slip traversal and absolute entries in installer archives', () => {
    expect(() =>
      assertSafeArchiveEntries(['kotlin-server/bin/intellij-server'], '/tmp/unpack'),
    ).not.toThrow();
    expect(() =>
      assertSafeArchiveEntries(['../../etc/evil'], '/tmp/unpack'),
    ).toThrow(/path traversal/);
    expect(() =>
      assertSafeArchiveEntries(['/etc/passwd'], '/tmp/unpack'),
    ).toThrow(/absolute path/);
  });

  it('rejects escaping symlinks inside extracted archives', () => {
    const unpackDir = makeTempDir('kt-sec-unpack-');
    const outsideDir = makeTempDir('kt-sec-outside-');
    fs.writeFileSync(path.join(outsideDir, 'target.txt'), 'hi', 'utf8');
    fs.symlinkSync(path.join(outsideDir, 'target.txt'), path.join(unpackDir, 'evil-link'));

    expect(() => assertNoEscapingSymlinks(unpackDir)).toThrow(/Unsafe symlink/);
  });

  it('only allows decompiling library archive URI schemes', () => {
    expect(() => assertDecompilableUri('jar:///a/b.jar!/Foo.class')).not.toThrow();
    expect(() => assertDecompilableUri('jrt:///java.base/java/lang/String.class')).not.toThrow();
    expect(() => assertDecompilableUri('file:///etc/passwd')).toThrow(/Unsupported URI scheme/);
    expect(() => assertDecompilableUri('https://example.com/a.jar')).toThrow(/Unsupported URI scheme/);
  });

  it('restricts cache deletion strictly to subdirectories of JetBrains/kotlin-intel caches', () => {
    const fakeHome = makeTempDir('kt-sec-home-');
    const brokerCache = path.join(fakeHome, '.cache', 'kotlin-intel-mcp');
    const jbRoot = path.join(fakeHome, 'Library', 'Caches', 'JetBrains', 'IntelliJServer');
    const validIndex = path.join(jbRoot, 'workspaces', 'abc123', 'index');
    fs.mkdirSync(validIndex, { recursive: true });

    expect(isSafeCacheDirToDelete(validIndex, brokerCache, fakeHome)).toBe(true);
    expect(isSafeCacheDirToDelete(jbRoot, brokerCache, fakeHome)).toBe(false);
    expect(isSafeCacheDirToDelete(fakeHome, brokerCache, fakeHome)).toBe(false);
    expect(isSafeCacheDirToDelete('/', brokerCache, fakeHome)).toBe(false);
  });
});
