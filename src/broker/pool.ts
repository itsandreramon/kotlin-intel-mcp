import type { IntelEngine, WorkspaceStatus } from '../engine/types.js';
import { KotlinLspEngine } from '../engine/kotlin-lsp/engine.js';
import { ensureKotlinLspInstalled } from '../engine/kotlin-lsp/installer.js';
import type { ResolvedLspBinary } from '../engine/kotlin-lsp/binary.js';
import {
  assertPathAllowed,
  resolveWorkspace,
  type ResolvedWorkspace,
} from '../workspace/resolver.js';
import type { BrokerConfig } from './config.js';

export type EngineFactory = (workspace: ResolvedWorkspace) => Promise<IntelEngine>;

interface PoolEntry {
  readonly workspace: ResolvedWorkspace;
  readonly engine: IntelEngine;
  lastUsedAt: number;
  inFlight: number;
  startPromise?: Promise<void> | undefined;
}

/**
 * Invisible multi-repo LRU workspace pool.
 * Routes any file path to its resolved outer workspace root, lazily starts a worker engine,
 * evicts least-recently-used workspaces when exceeding `maxActiveWorkspaces`, and shuts down
 * idle workspaces automatically after `idleTimeoutMs`.
 */
export class WorkspacePool {
  private readonly config: BrokerConfig;
  private readonly createEngine: EngineFactory;
  private readonly entries = new Map<string, PoolEntry>();
  private readonly now: () => number;
  private reaperTimer?: NodeJS.Timeout | undefined;
  private cachedBinary?: ResolvedLspBinary | undefined;

  constructor(
    config: BrokerConfig,
    options: {
      readonly engineFactory?: EngineFactory;
      readonly now?: () => number;
      readonly enableIdleReaper?: boolean;
    } = {},
  ) {
    this.config = config;
    this.now = options.now ?? (() => Date.now());
    this.createEngine = options.engineFactory ?? ((ws) => this.createDefaultEngine(ws));

    if (options.enableIdleReaper !== false) {
      const intervalMs = Math.max(5_000, Math.min(60_000, Math.floor(config.idleTimeoutMs / 4)));
      this.reaperTimer = setInterval(() => {
        void this.evictIdle();
      }, intervalMs);
      this.reaperTimer.unref();
    }
  }

  async withEngineForPath<T>(
    targetPath: string,
    fn: (entry: { readonly engine: IntelEngine; readonly workspace: ResolvedWorkspace }) => Promise<T>,
  ): Promise<T> {
    const resolved = await this.acquireEntry(targetPath);
    resolved.inFlight += 1;
    try {
      return await fn({ engine: resolved.engine, workspace: resolved.workspace });
    } finally {
      resolved.inFlight = Math.max(0, resolved.inFlight - 1);
      resolved.lastUsedAt = this.now();
    }
  }

  async getEngineForPath(targetPath: string): Promise<{
    readonly engine: IntelEngine;
    readonly workspace: ResolvedWorkspace;
  }> {
    const entry = await this.acquireEntry(targetPath);
    return { engine: entry.engine, workspace: entry.workspace };
  }

  assertAllowedPath(targetPath: string): void {
    assertPathAllowed(targetPath, this.config.allowedRoots);
  }

  private async acquireEntry(targetPath: string): Promise<PoolEntry> {
    this.assertAllowedPath(targetPath);
    const workspace = resolveWorkspace(targetPath);
    this.assertAllowedPath(workspace.root);
    let entry = this.entries.get(workspace.root);

    if (entry && entry.engine.status().phase !== 'stopped') {
      entry.lastUsedAt = this.now();
      if (entry.startPromise) {
        await entry.startPromise;
      }
      return entry;
    }

    await this.evictToCapacity(this.config.maxActiveWorkspaces - 1, workspace.root);

    const engine = await this.createEngine(workspace);
    entry = {
      workspace,
      engine,
      lastUsedAt: this.now(),
      inFlight: 0,
    };
    this.entries.set(workspace.root, entry);

    entry.startPromise = engine.start().finally(() => {
      if (entry) entry.startPromise = undefined;
    });
    await entry.startPromise;

    return entry;
  }

  listStatuses(): WorkspaceStatus[] {
    return [...this.entries.values()].map((entry) => entry.engine.status());
  }

  async evictIdle(): Promise<string[]> {
    const cutoff = this.now() - this.config.idleTimeoutMs;
    const evicted: string[] = [];

    for (const [root, entry] of [...this.entries.entries()]) {
      if (entry.inFlight === 0 && entry.lastUsedAt <= cutoff) {
        this.entries.delete(root);
        evicted.push(root);
        try {
          await entry.engine.stop();
        } catch {
          // Continue evicting remaining idle engines.
        }
      }
    }

    return evicted;
  }

  async shutdownAll(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }

    const active = [...this.entries.values()];
    this.entries.clear();
    await Promise.allSettled(active.map((entry) => entry.engine.stop()));
  }

  private async evictToCapacity(maxRemaining: number, keepRoot?: string): Promise<void> {
    const limit = Math.max(0, maxRemaining);
    while (this.entries.size > limit) {
      let oldestRoot: string | undefined;
      let oldestTime = Number.POSITIVE_INFINITY;

      for (const [root, entry] of this.entries) {
        if (root === keepRoot || entry.inFlight > 0) continue;
        if (entry.lastUsedAt < oldestTime) {
          oldestTime = entry.lastUsedAt;
          oldestRoot = root;
        }
      }

      if (!oldestRoot) break;
      const evicted = this.entries.get(oldestRoot);
      this.entries.delete(oldestRoot);
      if (evicted) {
        try {
          await evicted.engine.stop();
        } catch {
          // Ignore stop failures during LRU eviction.
        }
      }
    }
  }

  private async createDefaultEngine(workspace: ResolvedWorkspace): Promise<IntelEngine> {
    if (!this.cachedBinary) {
      this.cachedBinary = await ensureKotlinLspInstalled({
        ...(this.config.lspPath ? { configuredPath: this.config.lspPath } : {}),
        ...(this.config.lspVersion ? { pinnedVersion: this.config.lspVersion } : {}),
        ...(this.config.lspSha256 ? { pinnedSha256: this.config.lspSha256 } : {}),
        cacheDir: this.config.cacheDir,
        autoDownload: this.config.autoDownload,
      });
    }
    return new KotlinLspEngine(workspace, this.cachedBinary, this.config);
  }
}
