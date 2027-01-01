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
  ALLOWED_GITHUB_API_HOSTS,
  ALLOWED_JETBRAINS_DOWNLOAD_HOSTS,
  PINNED_KOTLIN_LSP_SHA256,
  PINNED_KOTLIN_LSP_VERSION,
  assertAllowedDownloadUrl,
  assertNoEscapingSymlinks,
  assertSafeArchiveEntries,
  assertSafeTarVerboseListing,
  assertSafeZipVerboseListing,
  getPinnedSha256,
} from '../../src/engine/kotlin-lsp/installer.js';
import { resolveFilePosition } from '../../src/workspace/position.js';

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

    // Nonexistent paths outside workspaceRoot must also fail uniformly with boundary error (no ENOENT leak).
    const nonexistentOutside = path.join(outsideDir, 'DoesNotExist.kt');
    expect(() =>
      applyWorkspaceEditToDisk(
        {
          changes: {
            [pathToFileURL(nonexistentOutside).href]: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                newText: 'x',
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

  it('refuses to edit symlinks even when the target is inside workspaceRoot', () => {
    const workspace = makeTempDir('kt-sec-ws-int-sym-');
    const realFile = path.join(workspace, 'Real.kt');
    fs.writeFileSync(realFile, 'val old = 1\n', 'utf8');
    const linkFile = path.join(workspace, 'Link.kt');
    fs.symlinkSync(realFile, linkFile);

    expect(() =>
      applyWorkspaceEditToDisk(
        {
          changes: {
            [pathToFileURL(linkFile).href]: [
              {
                range: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } },
                newText: 'new',
              },
            ],
          },
        },
        workspace,
      ),
    ).toThrow(/non-regular file or symlink/);
    expect(fs.readFileSync(realFile, 'utf8')).toBe('val old = 1\n');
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

  it('rejects escaping links and special files in tar verbose listings before extraction', () => {
    expect(() =>
      assertSafeTarVerboseListing(
        [
          'drwxr-xr-x 0/0 0 2026-01-01 00:00 kotlin-server/bin/',
          '-rwxr-xr-x 0/0 123 2026-01-01 00:00 kotlin-server/bin/intellij-server',
          'lrwxr-xr-x 0/0 0 2026-01-01 00:00 kotlin-server/lib/libfoo.so -> libfoo.so.1',
        ],
        '/tmp/unpack',
      ),
    ).not.toThrow();

    expect(() =>
      assertSafeTarVerboseListing(
        ['lrwxr-xr-x 0/0 0 2026-01-01 00:00 kotlin-server/evil -> ../../../etc/passwd'],
        '/tmp/unpack',
      ),
    ).toThrow(/Unsafe escaping link/);

    expect(() =>
      assertSafeTarVerboseListing(
        ['lrwxr-xr-x 0/0 0 2026-01-01 00:00 kotlin-server/evil -> /etc/passwd'],
        '/tmp/unpack',
      ),
    ).toThrow(/Unsafe absolute link target/);

    expect(() =>
      assertSafeTarVerboseListing(
        ['crw-r--r-- 0/0 1,3 2026-01-01 00:00 kotlin-server/null'],
        '/tmp/unpack',
      ),
    ).toThrow(/Unsafe special file/);

    expect(() =>
      assertSafeTarVerboseListing(
        ['srwxr-xr-x 0/0 0 2026-01-01 00:00 kotlin-server/sock'],
        '/tmp/unpack',
      ),
    ).toThrow(/Unsafe special file/);
  });

  it('rejects zip symlink-traversal chains (including unnormalized paths) and special files before extraction', () => {
    expect(() =>
      assertSafeZipVerboseListing(
        [
          '-rwxr-xr-x  3.0 unx  123 bx defN 26-Dec-01 00:00 kotlin-server/bin/intellij-server',
          'lrwxr-xr-x  3.0 unx   12 tx stor 26-Dec-01 00:00 kotlin-server/lib/libfoo.dylib',
        ],
        ['kotlin-server/bin/intellij-server', 'kotlin-server/lib/libfoo.dylib'],
      ),
    ).not.toThrow();

    expect(() =>
      assertSafeZipVerboseListing(
        [
          'lrwxr-xr-x  3.0 unx   10 tx stor 26-Dec-01 00:00 kotlin-server/escape',
          '-rw-r--r--  3.0 unx   10 tx defN 26-Dec-01 00:00 kotlin-server/escape/pwned.txt',
        ],
        ['kotlin-server/escape', 'kotlin-server/escape/pwned.txt'],
      ),
    ).toThrow(/writes through symlink/);

    expect(() =>
      assertSafeZipVerboseListing(
        [
          'lrwxr-xr-x  3.0 unx   10 tx stor 26-Dec-01 00:00 kotlin-server/escape',
          '-rw-r--r--  3.0 unx   10 tx defN 26-Dec-01 00:00 ./kotlin-server//escape/pwned.txt',
        ],
        ['kotlin-server/escape', './kotlin-server//escape/pwned.txt'],
      ),
    ).toThrow(/writes through symlink/);

    expect(() =>
      assertSafeZipVerboseListing(
        [
          'lrwxr-xr-x  3.0 unx   10 tx stor 26-Dec-01 00:00 ./kotlin-server/escape/',
          '-rw-r--r--  3.0 unx   10 tx defN 26-Dec-01 00:00 kotlin-server/sub/../escape/pwned.txt',
        ],
        ['./kotlin-server/escape/', 'kotlin-server/sub/../escape/pwned.txt'],
      ),
    ).toThrow(/writes through symlink/);

    expect(() =>
      assertSafeZipVerboseListing(
        ['prw-r--r--  3.0 unx    0 tx stor 26-Dec-01 00:00 kotlin-server/pipe'],
        ['kotlin-server/pipe'],
      ),
    ).toThrow(/Unsafe special file/);

    expect(() =>
      assertSafeZipVerboseListing(
        ['srwxr-xr-x  3.0 unx    0 tx stor 26-Dec-01 00:00 kotlin-server/sock'],
        ['kotlin-server/sock'],
      ),
    ).toThrow(/Unsafe special file/);
  });

  it('refuses reading non-regular files in resolveFilePosition when snapping symbols', () => {
    const dir = makeTempDir('kt-sec-pos-dir-');
    expect(() => resolveFilePosition({ path: dir, line: 1, symbol: 'Foo' })).toThrow(
      /Not a regular file/,
    );
  });

  it('enforces HTTPS and strict host allowlist on installer download URLs', () => {
    expect(() =>
      assertAllowedDownloadUrl(
        'https://download.jetbrains.com/language-server/kotlin-server/271.6135.0/kotlin-server-271.6135.0-aarch64.sit',
        ALLOWED_JETBRAINS_DOWNLOAD_HOSTS,
      ),
    ).not.toThrow();
    expect(() =>
      assertAllowedDownloadUrl(
        'https://download-cdn.jetbrains.com/file.sit',
        ALLOWED_JETBRAINS_DOWNLOAD_HOSTS,
      ),
    ).not.toThrow();
    expect(() =>
      assertAllowedDownloadUrl(
        'https://api.github.com/repos/Kotlin/kotlin-lsp/releases/latest',
        ALLOWED_GITHUB_API_HOSTS,
      ),
    ).not.toThrow();

    expect(() =>
      assertAllowedDownloadUrl('http://download.jetbrains.com/file.sit', ALLOWED_JETBRAINS_DOWNLOAD_HOSTS),
    ).toThrow(/non-HTTPS/);
    expect(() =>
      assertAllowedDownloadUrl('https://evil.example/file.sit', ALLOWED_JETBRAINS_DOWNLOAD_HOSTS),
    ).toThrow(/untrusted host/);
    expect(() =>
      assertAllowedDownloadUrl(
        'https://user:pass@download.jetbrains.com/file.sit',
        ALLOWED_JETBRAINS_DOWNLOAD_HOSTS,
      ),
    ).toThrow(/embedded credentials/);
  });

  it('pins SHA-256 checksums for all supported platforms of the default kotlin-lsp release', () => {
    const platforms = [
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'arm64'],
      ['linux', 'x64'],
      ['win32', 'arm64'],
      ['win32', 'x64'],
    ] as const;

    for (const [platform, arch] of platforms) {
      const sha = getPinnedSha256(PINNED_KOTLIN_LSP_VERSION, platform, arch);
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
      expect(PINNED_KOTLIN_LSP_SHA256[`${platform}/${arch}`]).toBe(sha);
    }
    expect(getPinnedSha256('999.0.0', 'darwin', 'arm64')).toBeUndefined();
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

    const validBrokerIndex = path.join(brokerCache, 'indexes', 'ws1');
    const managedLspDir = path.join(brokerCache, 'kotlin-lsp', '271.6135.0');
    fs.mkdirSync(validBrokerIndex, { recursive: true });
    fs.mkdirSync(managedLspDir, { recursive: true });

    expect(isSafeCacheDirToDelete(validIndex, brokerCache, fakeHome)).toBe(true);
    expect(isSafeCacheDirToDelete(validBrokerIndex, brokerCache, fakeHome)).toBe(true);
    expect(isSafeCacheDirToDelete(path.join(brokerCache, 'kotlin-lsp'), brokerCache, fakeHome)).toBe(false);
    expect(isSafeCacheDirToDelete(managedLspDir, brokerCache, fakeHome)).toBe(false);
    expect(isSafeCacheDirToDelete(jbRoot, brokerCache, fakeHome)).toBe(false);
    expect(isSafeCacheDirToDelete(fakeHome, brokerCache, fakeHome)).toBe(false);
    expect(isSafeCacheDirToDelete('/', brokerCache, fakeHome)).toBe(false);
  });
});
