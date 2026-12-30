import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBrokerConfig } from '../../src/broker/config.js';
import { WorkspacePool } from '../../src/broker/pool.js';
import type { IntelEngine, WorkspacePhase, WorkspaceStatus } from '../../src/engine/types.js';

const tempDirs: string[] = [];

function createFakeRepo(name: string): { root: string; file: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `kt-pool-${name}-`)));
  tempDirs.push(root);
  fs.writeFileSync(path.join(root, 'settings.gradle.kts'), `rootProject.name = "${name}"\n`);
  const file = path.join(root, 'src', 'Main.kt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'fun main() {}\n');
  return { root, file };
}

class FakeEngine implements IntelEngine {
  readonly kind = 'kotlin-lsp' as const;
  readonly workspaceRoot: string;
  phase: WorkspacePhase = 'stopped';
  startCount = 0;
  stopCount = 0;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  async start(): Promise<void> {
    this.startCount += 1;
    this.phase = 'ready';
  }

  status(): WorkspaceStatus {
    return {
      workspaceRoot: this.workspaceRoot,
      engine: this.kind,
      phase: this.phase,
      recentImportLogs: [],
    };
  }

  async waitUntilReady(): Promise<WorkspaceStatus> {
    return this.status();
  }

  async stop(): Promise<void> {
    this.stopCount += 1;
    this.phase = 'stopped';
  }

  async reloadWorkspace(): Promise<WorkspaceStatus> {
    return this.status();
  }

  async clearCacheAndRestart(): Promise<WorkspaceStatus> {
    return this.status();
  }

  async getDiagnostics() { return []; }
  async getHover() { return null; }
  async getDefinitions() { return []; }
  async getTypeDefinitions() { return []; }
  async getImplementations() { return []; }
  async getReferences() { return []; }
  async getDocumentSymbols() { return []; }
  async searchWorkspaceSymbols() { return []; }
  async getCodeActions() { return []; }
  async applyCodeAction() { return { title: '', applied: false, changedFiles: [] }; }
  async renameSymbol() {
    return { newName: '', dryRun: true, applied: false, totalEdits: 0, files: [] };
  }
  async decompile() { return null; }
  async getCallHierarchy() { return []; }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('WorkspacePool', () => {
  it('reuses warm workspaces and LRU-evicts oldest when exceeding capacity', async () => {
    let clock = 1_000;
    const created = new Map<string, FakeEngine>();

    const pool = new WorkspacePool(
      loadBrokerConfig({ maxActiveWorkspaces: 2, idleTimeoutMs: 60_000 }),
      {
        now: () => clock,
        enableIdleReaper: false,
        engineFactory: async (ws) => {
          const eng = new FakeEngine(ws.root);
          created.set(ws.root, eng);
          return eng;
        },
      },
    );

    const repoA = createFakeRepo('a');
    const repoB = createFakeRepo('b');
    const repoC = createFakeRepo('c');

    await pool.getEngineForPath(repoA.file);
    clock += 100;
    await pool.getEngineForPath(repoB.file);
    clock += 100;
    // Touch A so B becomes least-recently used
    await pool.getEngineForPath(repoA.file);
    expect(created.get(repoA.root)?.startCount).toBe(1);

    clock += 100;
    await pool.getEngineForPath(repoC.file);

    expect(created.get(repoB.root)?.stopCount).toBe(1);
    expect(created.get(repoA.root)?.stopCount).toBe(0);
    expect(pool.listStatuses().map((s) => s.workspaceRoot).sort()).toEqual(
      [repoA.root, repoC.root].sort(),
    );

    // Advance past idle TTL -> evictIdle stops both
    clock += 100_000;
    const evicted = await pool.evictIdle();
    expect(evicted).toHaveLength(2);
    expect(pool.listStatuses()).toHaveLength(0);
  });

  it('never evicts a workspace with an active in-flight request', async () => {
    let clock = 1_000;
    const created = new Map<string, FakeEngine>();

    const pool = new WorkspacePool(
      loadBrokerConfig({ maxActiveWorkspaces: 1, idleTimeoutMs: 1_000 }),
      {
        now: () => clock,
        enableIdleReaper: false,
        engineFactory: async (ws) => {
          const eng = new FakeEngine(ws.root);
          created.set(ws.root, eng);
          return eng;
        },
      },
    );

    const repoA = createFakeRepo('inflight-a');
    const repoB = createFakeRepo('inflight-b');

    await pool.withEngineForPath(repoA.file, async () => {
      clock += 10_000;
      // Idle eviction must skip repoA while in-flight
      expect(await pool.evictIdle()).toEqual([]);
      // Opening repoB while repoA is in-flight must not stop repoA
      await pool.getEngineForPath(repoB.file);
      expect(created.get(repoA.root)?.stopCount).toBe(0);
    });

    // Once repoA finishes and ages out, idle eviction stops it cleanly
    clock += 10_000;
    const evicted = await pool.evictIdle();
    expect(evicted).toContain(repoA.root);
    expect(created.get(repoA.root)?.stopCount).toBe(1);
  });
});
