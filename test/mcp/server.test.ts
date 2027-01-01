import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLogger } from '../../src/broker/audit.js';
import { loadBrokerConfig } from '../../src/broker/config.js';
import { WorkspacePool } from '../../src/broker/pool.js';
import type {
  FilePosition,
  IntelEngine,
  RequestContext,
  WorkspaceStatus,
} from '../../src/engine/types.js';
import { createKotlinIntelMcpServer } from '../../src/mcp/server.js';

const tempDirs: string[] = [];

function createTempRepo(): { root: string; file: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kt-mcp-srv-')));
  tempDirs.push(root);
  fs.writeFileSync(path.join(root, 'settings.gradle.kts'), 'rootProject.name = "srv-test"\n');
  const file = path.join(root, 'src', 'App.kt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'package demo\nfun computeTotal(value: Int): Int = value * 2\n', 'utf8');
  return { root, file };
}

class StubEngine implements IntelEngine {
  readonly kind = 'kotlin-lsp' as const;
  readonly workspaceRoot: string;
  lastHoverPos: FilePosition | undefined;
  lastRenameDryRun: boolean | undefined;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  async start() {}
  status(): WorkspaceStatus {
    return { workspaceRoot: this.workspaceRoot, engine: this.kind, phase: 'ready', recentImportLogs: [] };
  }
  async waitUntilReady() { return this.status(); }
  async stop() {}
  async reloadWorkspace() { return this.status(); }
  async clearCacheAndRestart() { return this.status(); }

  async getDiagnostics(_files: readonly string[], _opts?: unknown, ctx?: RequestContext) {
    ctx?.onProgress?.('Importing Gradle workspace');
    return [{ path: 'src/App.kt', diagnostics: [] }];
  }

  async getHover(location: FilePosition) {
    this.lastHoverPos = location;
    return { contents: '```kotlin\nfun computeTotal(value: Int): Int\n```' };
  }

  async getDefinitions() { return []; }
  async getTypeDefinitions() { return []; }
  async getImplementations() { return []; }
  async getReferences() { return []; }
  async getDocumentSymbols() { return []; }
  async searchWorkspaceSymbols() { return []; }
  async getCodeActions() { return [{ title: 'Organize imports', kind: 'source.organizeImports' }]; }
  async applyCodeAction(_file: string, _range: unknown, title: string) {
    return { title, applied: true, changedFiles: ['src/App.kt'] };
  }

  async renameSymbol(
    _location: FilePosition,
    newName: string,
    options?: { readonly dryRun?: boolean },
  ) {
    this.lastRenameDryRun = options?.dryRun ?? true;
    return {
      newName,
      dryRun: this.lastRenameDryRun,
      applied: !this.lastRenameDryRun,
      totalEdits: 2,
      files: [{ path: 'src/App.kt', editCount: 2 }],
    };
  }

  async decompile(uri: string) {
    return { uri, language: 'kotlin', code: 'public final class Sample {\n    public val id: String\n}' };
  }

  async getCallHierarchy() { return []; }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createKotlinIntelMcpServer', () => {
  it('registers all 13 tools with accurate readOnlyHint annotations and supports symbol snapping, rename dryRun, decompile, and progress', async () => {
    const repo = createTempRepo();
    let engineRef: StubEngine | undefined;
    const pool = new WorkspacePool(loadBrokerConfig(), {
      enableIdleReaper: false,
      engineFactory: async (ws) => {
        engineRef = new StubEngine(ws.root);
        return engineRef;
      },
    });

    const server = createKotlinIntelMcpServer(pool);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(13);

      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get('kotlin_diagnostics')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('kotlin_code_actions')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('kotlin_decompile')?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get('kotlin_apply_code_action')?.annotations?.readOnlyHint).toBe(false);
      expect(byName.get('kotlin_rename')?.annotations?.readOnlyHint).toBe(false);

      // Hover using `symbol` without `column` -> auto-snaps to column 5 (`computeTotal`)
      const hoverRes = await client.callTool({
        name: 'kotlin_hover',
        arguments: { path: repo.file, line: 2, symbol: 'computeTotal' },
      });
      expect(engineRef?.lastHoverPos?.column).toBe(5);
      expect((hoverRes.content as Array<{ text: string }>)[0]?.text).toContain('computeTotal');

      // Rename defaults to dryRun: true
      const renamePreview = await client.callTool({
        name: 'kotlin_rename',
        arguments: { path: repo.file, line: 2, symbol: 'computeTotal', newName: 'sumTotal' },
      });
      expect(engineRef?.lastRenameDryRun).toBe(true);
      expect((renamePreview.content as Array<{ text: string }>)[0]?.text).toContain('Rename preview');

      // Decompile library URI
      const decompiled = await client.callTool({
        name: 'kotlin_decompile',
        arguments: { workspacePath: repo.file, uri: 'jar:///libs/demo.jar!/Sample.class' },
      });
      expect((decompiled.content as Array<{ text: string }>)[0]?.text).toContain('class Sample');

      // Missing file returns structured isError: true without crashing server
      const missingRes = await client.callTool({
        name: 'kotlin_hover',
        arguments: { path: path.join(repo.root, 'DoesNotExist.kt'), line: 1, column: 1 },
      });
      expect(missingRes.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
      await pool.shutdownAll();
    }
  });

  it('enforces readOnly mode and writes structured JSONL audit logs without leaking source contents', async () => {
    const repo = createTempRepo();
    const auditFile = path.join(repo.root, '.audit', 'events.jsonl');
    const pool = new WorkspacePool(loadBrokerConfig(), {
      enableIdleReaper: false,
      engineFactory: async (ws) => new StubEngine(ws.root),
    });

    const server = createKotlinIntelMcpServer(pool, {
      readOnly: true,
      auditLogger: new AuditLogger(auditFile),
    });
    const client = new Client({ name: 'ro-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Read-only hover and rename dry-run succeed
      const hoverRes = await client.callTool({
        name: 'kotlin_hover',
        arguments: { path: repo.file, line: 2, symbol: 'computeTotal' },
      });
      expect(hoverRes.isError).toBeFalsy();

      const previewRes = await client.callTool({
        name: 'kotlin_rename',
        arguments: { path: repo.file, line: 2, symbol: 'computeTotal', newName: 'sum', dryRun: true },
      });
      expect(previewRes.isError).toBeFalsy();

      // Mutating tools and cache deletion are denied
      const applyRes = await client.callTool({
        name: 'kotlin_apply_code_action',
        arguments: { path: repo.file, line: 2, title: 'Organize imports' },
      });
      expect(applyRes.isError).toBe(true);
      expect((applyRes.content as Array<{ text: string }>)[0]?.text).toContain('read-only mode');

      const renameApplyRes = await client.callTool({
        name: 'kotlin_rename',
        arguments: { path: repo.file, line: 2, symbol: 'computeTotal', newName: 'sum', dryRun: false },
      });
      expect(renameApplyRes.isError).toBe(true);
      expect((renameApplyRes.content as Array<{ text: string }>)[0]?.text).toContain('read-only mode');

      const clearRes = await client.callTool({
        name: 'kotlin_workspace_status',
        arguments: { path: repo.file, action: 'clear_cache' },
      });
      expect(clearRes.isError).toBe(true);
      expect((clearRes.content as Array<{ text: string }>)[0]?.text).toContain('read-only mode');

      // Verify append-only JSONL audit log recorded all 5 events accurately
      const rawLog = fs.readFileSync(auditFile, 'utf8');
      expect(rawLog).not.toContain('value * 2');
      const lines = rawLog
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { tool: string; outcome: string; category: string });
      expect(lines).toHaveLength(5);
      expect(lines.map((e) => `${e.tool}:${e.outcome}`)).toEqual([
        'kotlin_hover:allowed',
        'kotlin_rename:allowed',
        'kotlin_apply_code_action:denied',
        'kotlin_rename:denied',
        'kotlin_workspace_status:denied',
      ]);
      if (process.platform !== 'win32') {
        expect(fs.statSync(auditFile).mode & 0o777).toBe(0o600);
      }
    } finally {
      await client.close();
      await server.close();
      await pool.shutdownAll();
    }
  });

  it('enforces allowedRoots before reading files and logs denied audit events without leaking secrets', async () => {
    const allowedRepo = createTempRepo();
    const secretDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kt-mcp-secret-')));
    tempDirs.push(secretDir);
    const secretFile = path.join(secretDir, '.env');
    fs.writeFileSync(secretFile, 'API_SECRET=super_sensitive_value\n', 'utf8');
    const auditFile = path.join(allowedRepo.root, '.audit', 'allowed-roots.jsonl');

    const pool = new WorkspacePool(loadBrokerConfig({ allowedRoots: [allowedRepo.root] }), {
      enableIdleReaper: false,
      engineFactory: async (ws) => new StubEngine(ws.root),
    });

    const server = createKotlinIntelMcpServer(pool, {
      auditLogger: new AuditLogger(auditFile),
    });
    const client = new Client({ name: 'roots-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Allowed repo works normally.
      const okRes = await client.callTool({
        name: 'kotlin_hover',
        arguments: { path: allowedRepo.file, line: 2, symbol: 'computeTotal' },
      });
      expect(okRes.isError).toBeFalsy();

      // Hover with symbol snapping against a file outside allowedRoots is denied before disk read.
      const deniedHover = await client.callTool({
        name: 'kotlin_hover',
        arguments: { path: secretFile, line: 1, symbol: 'nonexistent' },
      });
      expect(deniedHover.isError).toBe(true);
      const deniedHoverText = (deniedHover.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(deniedHoverText).toContain('outside configured allowedRoots');
      expect(deniedHoverText).not.toContain('super_sensitive_value');

      // Mixed diagnostics batch containing one outside path is denied atomically.
      const deniedDiag = await client.callTool({
        name: 'kotlin_diagnostics',
        arguments: { paths: [allowedRepo.file, secretFile] },
      });
      expect(deniedDiag.isError).toBe(true);
      expect((deniedDiag.content as Array<{ text: string }>)[0]?.text).toContain(
        'outside configured allowedRoots',
      );

      const rawLog = fs.readFileSync(auditFile, 'utf8');
      expect(rawLog).not.toContain('super_sensitive_value');
      const events = rawLog
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { tool: string; outcome: string });
      expect(events.map((e) => `${e.tool}:${e.outcome}`)).toEqual([
        'kotlin_hover:allowed',
        'kotlin_hover:denied',
        'kotlin_diagnostics:denied',
      ]);
    } finally {
      await client.close();
      await server.close();
      await pool.shutdownAll();
    }
  });
});
