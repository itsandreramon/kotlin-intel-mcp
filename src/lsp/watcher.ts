import * as fs from 'node:fs';
import * as path from 'node:path';

export type WatchedFileKind = 'source' | 'build';

export interface WatchedBatch {
  readonly sourceFiles: readonly string[];
  readonly buildFiles: readonly string[];
}

export interface WorkspaceWatcherOptions {
  readonly debounceMs?: number;
  readonly maxPendingPaths?: number;
  readonly onBatch: (batch: WatchedBatch) => void;
  readonly onError?: (error: Error) => void;
}

const IGNORED_SEGMENTS = new Set([
  '.git',
  '.gradle',
  '.idea',
  '.kotlin',
  '.swiftpm-locks',
  '.xcode',
  'build',
  'node_modules',
  'DerivedData',
  'Derived',
  'out',
  'target',
]);

const SOURCE_EXTENSIONS = new Set(['.kt', '.kts', '.java']);

const BUILD_FILE_NAMES = new Set([
  'settings.gradle.kts',
  'settings.gradle',
  'build.gradle.kts',
  'build.gradle',
  'gradle.properties',
  'libs.versions.toml',
  'pom.xml',
  'MODULE.bazel',
  'WORKSPACE.bazel',
  'WORKSPACE',
]);

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MAX_PENDING_PATHS = 500;

/**
 * Classifies a workspace-relative path into `'build'`, `'source'`, or `null` (ignored).
 * Rejects build-output/VCS/cache directories and atomic temp files.
 */
export function classifyWatchedRelativePath(relativePath: string): WatchedFileKind | null {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (!segment || segment === '..' || IGNORED_SEGMENTS.has(segment)) {
      return null;
    }
  }

  const baseName = segments[segments.length - 1]!;
  if (baseName.includes('.kt-intel-tmp-') || baseName.endsWith('~') || baseName.startsWith('.#')) {
    return null;
  }

  if (BUILD_FILE_NAMES.has(baseName)) {
    return 'build';
  }

  const ext = path.extname(baseName).toLowerCase();
  if (SOURCE_EXTENSIONS.has(ext)) {
    return 'source';
  }

  return null;
}

/**
 * Native recursive filesystem watcher for persistent MCP sessions.
 * Coalesces bursts of edits with a debounce timer, ignores build/VCS storms, caps pending queues
 * to prevent memory exhaustion, and degrades gracefully if the OS watcher hits limits.
 */
export class WorkspaceWatcher {
  private readonly workspaceRoot: string;
  private readonly debounceMs: number;
  private readonly maxPendingPaths: number;
  private readonly onBatch: (batch: WatchedBatch) => void;
  private readonly onError: ((error: Error) => void) | undefined;

  private watcher: fs.FSWatcher | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private readonly pendingSources = new Set<string>();
  private readonly pendingBuilds = new Set<string>();
  private active = false;

  constructor(workspaceRoot: string, options: WorkspaceWatcherOptions) {
    this.workspaceRoot = normalizeWatchRoot(workspaceRoot);
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.maxPendingPaths = options.maxPendingPaths ?? DEFAULT_MAX_PENDING_PATHS;
    this.onBatch = options.onBatch;
    this.onError = options.onError;
  }

  isActive(): boolean {
    return this.active;
  }

  start(): boolean {
    if (this.active) return true;

    try {
      const watcher = fs.watch(
        this.workspaceRoot,
        { recursive: true, persistent: false },
        (_eventType, filename) => {
          if (!filename) return;
          const relPath = typeof filename === 'string' ? filename : String(filename);
          this.handleEvent(relPath);
        },
      );

      watcher.on('error', (error) => {
        const err = error instanceof Error ? error : new Error(String(error));
        this.stop();
        this.onError?.(err);
      });

      this.watcher = watcher;
      this.active = true;
      return true;
    } catch (error) {
      this.active = false;
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  stop(): void {
    this.active = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.pendingSources.clear();
    this.pendingBuilds.clear();
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore close failures during teardown.
      }
      this.watcher = undefined;
    }
  }

  /** Exposed internally for deterministic testing without waiting on OS FSEvents timing. */
  handleEvent(relativePath: string): void {
    if (!this.active) return;

    const kind = classifyWatchedRelativePath(relativePath);
    if (!kind) return;

    const resolved = path.resolve(this.workspaceRoot, relativePath);
    const relCheck = path.relative(this.workspaceRoot, resolved);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return;
    }

    const totalPending = this.pendingSources.size + this.pendingBuilds.size;
    if (kind === 'build') {
      if (this.pendingBuilds.size < this.maxPendingPaths) {
        this.pendingBuilds.add(resolved);
      }
    } else if (totalPending < this.maxPendingPaths) {
      this.pendingSources.add(resolved);
    }

    this.scheduleFlush();
  }

  /** Flushes any debounced filesystem events synchronously before a query runs. */
  flushNow(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.flush();
  }

  private scheduleFlush(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.flush();
    }, this.debounceMs);
    this.debounceTimer.unref();
  }

  private flush(): void {
    if (!this.active) return;
    if (this.pendingSources.size === 0 && this.pendingBuilds.size === 0) return;

    const sourceFiles = [...this.pendingSources];
    const buildFiles = [...this.pendingBuilds];
    this.pendingSources.clear();
    this.pendingBuilds.clear();

    try {
      this.onBatch({ sourceFiles, buildFiles });
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

function normalizeWatchRoot(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}
