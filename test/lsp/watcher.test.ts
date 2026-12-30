import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WorkspaceWatcher,
  classifyWatchedRelativePath,
  type WatchedBatch,
} from '../../src/lsp/watcher.js';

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

describe('classifyWatchedRelativePath', () => {
  it('classifies Kotlin/Java sources and Gradle/Maven/Bazel build files', () => {
    expect(classifyWatchedRelativePath('src/main/kotlin/App.kt')).toBe('source');
    expect(classifyWatchedRelativePath('app/src/Main.java')).toBe('source');
    expect(classifyWatchedRelativePath('scripts/helper.kts')).toBe('source');
    expect(classifyWatchedRelativePath('settings.gradle.kts')).toBe('build');
    expect(classifyWatchedRelativePath('app/build.gradle.kts')).toBe('build');
    expect(classifyWatchedRelativePath('gradle/libs.versions.toml')).toBe('build');
    expect(classifyWatchedRelativePath('pom.xml')).toBe('build');
    expect(classifyWatchedRelativePath('MODULE.bazel')).toBe('build');
  });

  it('ignores build/VCS/cache directories, temp files, and non-Kotlin files', () => {
    expect(classifyWatchedRelativePath('build/generated/Foo.kt')).toBeNull();
    expect(classifyWatchedRelativePath('app/build/classes/Main.java')).toBeNull();
    expect(classifyWatchedRelativePath('.gradle/cache/build.gradle.kts')).toBeNull();
    expect(classifyWatchedRelativePath('.git/objects/Foo.kt')).toBeNull();
    expect(classifyWatchedRelativePath('node_modules/pkg/index.kt')).toBeNull();
    expect(classifyWatchedRelativePath('src/App.kt.kt-intel-tmp-a1b2c3')).toBeNull();
    expect(classifyWatchedRelativePath('src/App.kt~')).toBeNull();
    expect(classifyWatchedRelativePath('README.md')).toBeNull();
    expect(classifyWatchedRelativePath('../outside/App.kt')).toBeNull();
  });
});

describe('WorkspaceWatcher', () => {
  it('coalesces rapid edits within the debounce window and bounds pending queue size', async () => {
    const root = makeTempDir('kt-watch-debounce-');
    const batches: WatchedBatch[] = [];
    const watcher = new WorkspaceWatcher(root, {
      debounceMs: 30,
      maxPendingPaths: 3,
      onBatch: (batch) => batches.push(batch),
    });

    expect(watcher.start()).toBe(true);
    expect(watcher.isActive()).toBe(true);

    try {
      watcher.handleEvent('src/A.kt');
      watcher.handleEvent('src/A.kt'); // duplicate
      watcher.handleEvent('src/B.kt');
      watcher.handleEvent('src/C.kt');
      watcher.handleEvent('src/D.kt'); // exceeds maxPendingPaths=3
      watcher.handleEvent('build/ignored/E.kt'); // ignored
      watcher.handleEvent('build.gradle.kts'); // build file still tracked

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(batches).toHaveLength(1);
      expect(batches[0]!.sourceFiles).toHaveLength(3);
      expect(batches[0]!.buildFiles).toEqual([path.join(root, 'build.gradle.kts')]);
    } finally {
      watcher.stop();
    }

    expect(watcher.isActive()).toBe(false);
  });

  it('flushes queued events immediately when flushNow is called before the debounce expires', () => {
    const root = makeTempDir('kt-watch-flush-');
    const batches: WatchedBatch[] = [];
    const watcher = new WorkspaceWatcher(root, {
      debounceMs: 5_000,
      onBatch: (batch) => batches.push(batch),
    });

    expect(watcher.start()).toBe(true);

    try {
      watcher.handleEvent('src/Immediate.kt');
      watcher.handleEvent('gradle/libs.versions.toml');
      expect(batches).toHaveLength(0);

      watcher.flushNow();
      expect(batches).toHaveLength(1);
      expect(batches[0]!.sourceFiles).toEqual([path.join(root, 'src', 'Immediate.kt')]);
      expect(batches[0]!.buildFiles).toEqual([path.join(root, 'gradle', 'libs.versions.toml')]);

      // Calling flushNow with an empty queue is a no-op.
      watcher.flushNow();
      expect(batches).toHaveLength(1);
    } finally {
      watcher.stop();
    }
  });

  it('detects live filesystem edits to Kotlin and Gradle files and stops cleanly', async () => {
    const root = makeTempDir('kt-watch-live-');
    const srcDir = path.join(root, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const ktFile = path.join(srcDir, 'Sample.kt');
    fs.writeFileSync(ktFile, 'val x = 1\n', 'utf8');

    const batches: WatchedBatch[] = [];
    const watcher = new WorkspaceWatcher(root, {
      debounceMs: 40,
      onBatch: (batch) => batches.push(batch),
    });

    expect(watcher.start()).toBe(true);

    try {
      // Allow OS watcher to settle briefly before mutating files.
      await new Promise((resolve) => setTimeout(resolve, 50));
      fs.writeFileSync(ktFile, 'val x = 2\n', 'utf8');
      fs.writeFileSync(path.join(root, 'build.gradle.kts'), '// updated\n', 'utf8');

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const allSources = batches.flatMap((b) => b.sourceFiles);
        const allBuilds = batches.flatMap((b) => b.buildFiles);
        if (allSources.some((f) => f.endsWith('Sample.kt')) && allBuilds.some((f) => f.endsWith('build.gradle.kts'))) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(batches.flatMap((b) => b.sourceFiles).some((f) => f.endsWith('Sample.kt'))).toBe(true);
      expect(batches.flatMap((b) => b.buildFiles).some((f) => f.endsWith('build.gradle.kts'))).toBe(true);
    } finally {
      watcher.stop();
    }

    expect(watcher.isActive()).toBe(false);
  });
});
