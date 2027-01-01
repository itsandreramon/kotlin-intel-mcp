import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrokerConfig } from '../../broker/config.js';
import { PACKAGE_VERSION } from '../../version.js';
import { LspConnection, JsonRpcResponseError } from '../../lsp/connection.js';
import {
  DiskDocumentSync,
  filePathToUri,
  uriToDisplayPath,
} from '../../lsp/documentSync.js';
import { WorkspaceWatcher, type WatchedBatch } from '../../lsp/watcher.js';
import type { ResolvedWorkspace } from '../../workspace/resolver.js';
import type {
  AppliedCodeActionResult,
  CallHierarchyItem,
  CodeActionItem,
  DecompiledDocument,
  DiagnosticItem,
  DiagnosticResult,
  DiagnosticSeverity,
  DiagnosticsOptions,
  DocumentSymbolItem,
  FilePosition,
  HoverResult,
  IntelEngine,
  LineRange,
  RelatedDiagnostic,
  RenameFileSummary,
  RenameResult,
  RequestContext,
  SymbolLocation,
  WorkspacePhase,
  WorkspaceStatus,
  WorkspaceSymbolItem,
} from '../types.js';
import { buildSpawnSpec, type ResolvedLspBinary } from './binary.js';
import { ImportWarningCollector } from './importWarnings.js';

const LICENSE_EXIT_CODE = 7;
const MAX_IMPORT_LOG_LINES = 200;
const KILL_GRACE_MS = 4_000;
const IDLE_IMPORT_GRACE_MS = 1_500;
const POST_IMPORT_SETTLE_MS = 250;

interface LspPosition {
  line: number;
  character: number;
}

interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

interface LspLocation {
  uri: string;
  range: LspRange;
}

interface LspLocationLink {
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange?: LspRange;
}

interface LspDiagnosticRelated {
  location: LspLocation;
  message: string;
}

interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
  relatedInformation?: LspDiagnosticRelated[];
}

interface LspTextEdit {
  range: LspRange;
  newText: string;
}

interface LspTextDocumentEdit {
  textDocument: { uri: string };
  edits: LspTextEdit[];
}

interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<LspTextDocumentEdit | Record<string, unknown>>;
}

interface LspCodeAction {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  edit?: LspWorkspaceEdit;
  command?: { title?: string; command: string; arguments?: unknown[] };
  data?: unknown;
}

interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange?: LspRange;
  children?: LspDocumentSymbol[];
}

interface LspSymbolInformation {
  name: string;
  kind: number;
  containerName?: string;
  location: LspLocation;
}

interface LspCallHierarchyItem {
  name: string;
  kind: number;
  detail?: string;
  uri: string;
  range: LspRange;
  selectionRange: LspRange;
  data?: unknown;
}

const SYMBOL_KIND_NAMES: Record<number, string> = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enumMember',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'typeParameter',
};

const SEVERITY_ORDER: Record<DiagnosticSeverity, number> = {
  error: 1,
  warning: 2,
  info: 3,
  hint: 4,
};

export class KotlinLspEngine implements IntelEngine {
  readonly kind = 'kotlin-lsp' as const;
  readonly workspaceRoot: string;

  private readonly workspace: ResolvedWorkspace;
  private readonly binary: ResolvedLspBinary;
  private readonly config: BrokerConfig;

  private child: ChildProcessWithoutNullStreams | undefined;
  private connection: LspConnection | undefined;
  private docSync: DiskDocumentSync | undefined;
  private watcher: WorkspaceWatcher | undefined;
  private usingRouter = false;

  private phase: WorkspacePhase = 'stopped';
  private indexDir: string | undefined;
  private lastError: string | undefined;
  private readonly recentImportLogs: string[] = [];
  private readonly importWarningCollector = new ImportWarningCollector();
  private readonly publishedDiagnostics = new Map<string, LspDiagnostic[]>();
  private readonly activeProgressTokens = new Set<string>();
  private sawImportEvent = false;
  private importFinished = false;
  private readyResolvers: Array<(status: WorkspaceStatus) => void> = [];
  private readonly progressListeners = new Set<(message: string) => void>();
  private startPromise: Promise<void> | undefined;
  private idleReadyTimer: NodeJS.Timeout | undefined;
  private allowServerApplyEdit = false;

  constructor(
    workspace: ResolvedWorkspace,
    binary: ResolvedLspBinary,
    config: BrokerConfig,
  ) {
    this.workspace = workspace;
    this.workspaceRoot = workspace.root;
    this.binary = binary;
    this.config = config;
  }

  status(): WorkspaceStatus {
    const warnings = this.importWarningCollector.warnings();
    return {
      workspaceRoot: this.workspaceRoot,
      engine: this.kind,
      phase: this.phase,
      ...(this.indexDir ? { indexDir: this.indexDir } : {}),
      ...(this.workspace.buildTool !== 'unknown' ? { buildTool: this.workspace.buildTool } : {}),
      ...(warnings.length > 0 ? { importWarnings: warnings } : {}),
      recentImportLogs: [...this.recentImportLogs],
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  async start(): Promise<void> {
    if (this.phase === 'ready' || this.phase === 'importing') return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.doStart().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    this.phase = 'starting';
    this.lastError = undefined;
    this.sawImportEvent = false;
    this.importFinished = false;
    this.activeProgressTokens.clear();
    this.publishedDiagnostics.clear();
    this.recentImportLogs.length = 0;
    this.importWarningCollector.reset();

    const spec = buildSpawnSpec(this.binary, {
      preferRouter: this.config.preferRouter,
      idleTimeoutMs: this.config.idleTimeoutMs,
    });
    this.usingRouter = spec.usingRouter;

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if (this.workspace.javaHome) {
      childEnv['JAVA_HOME'] = this.workspace.javaHome;
    }
    if (this.workspace.androidHome) {
      childEnv['ANDROID_HOME'] = this.workspace.androidHome;
      childEnv['ANDROID_SDK_ROOT'] = this.workspace.androidHome;
    }

    const child = spawn(spec.command, [...spec.args], {
      cwd: this.workspaceRoot,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) this.appendLog(`[stderr] ${trimmed}`);
      }
    });

    child.once('exit', (code, signal) => {
      this.clearIdleReadyTimer();
      if (code === LICENSE_EXIT_CODE) {
        this.lastError =
          'JetBrains kotlin-lsp exited with code 7 (expired alpha build or license error). ' +
          'Run `brew upgrade kotlin-lsp` or `kotlin-intel-mcp setup --update`.';
        this.phase = 'error';
      } else if (this.phase !== 'stopped') {
        this.lastError = `kotlin-lsp exited unexpectedly (code=${code}, signal=${signal})`;
        this.phase = 'error';
      }
      this.resolveReadyWaiters();
    });

    const connection = new LspConnection(child.stdout, child.stdin);
    this.connection = connection;
    this.docSync = new DiskDocumentSync(connection);

    this.registerServerHandlers(connection);

    const workspaceUri = filePathToUri(this.workspaceRoot);
    const initResult = await connection.sendRequest<Record<string, unknown>>(
      'initialize',
      {
        processId: process.pid,
        clientInfo: { name: 'kotlin-intel-mcp', version: PACKAGE_VERSION },
        rootUri: workspaceUri,
        rootPath: this.workspaceRoot,
        workspaceFolders: [
          { uri: workspaceUri, name: path.basename(this.workspaceRoot) },
        ],
        initializationOptions: this.buildInitializationOptions(workspaceUri),
        capabilities: buildClientCapabilities(),
      },
      this.config.importTimeoutMs,
    );

    const capabilities = initResult?.['capabilities'] as Record<string, unknown> | undefined;
    const experimental = capabilities?.['experimental'] as Record<string, unknown> | undefined;
    if (typeof experimental?.['indexDir'] === 'string') {
      this.indexDir = experimental['indexDir'];
    }

    if (this.phase === 'starting') {
      this.phase = 'importing';
    }

    connection.sendNotification('initialized', {});

    this.startWatcherIfEnabled();

    // If the server already cached the workspace or doesn't emit workspaceImportState, promote to
    // ready once no import/progress events are active after a short grace window.
    this.scheduleIdleReadyCheck();
  }

  private startWatcherIfEnabled(): void {
    this.watcher?.stop();
    this.watcher = undefined;
    if (!this.config.watchFiles) {
      this.docSync?.snapshotBuildFiles(this.workspaceRoot);
      return;
    }

    const watcher = new WorkspaceWatcher(this.workspaceRoot, {
      onBatch: (batch) => this.handleWatchedBatch(batch),
      onError: (err) => {
        this.appendLog(`[watcher] Disabled after error (falling back to polling): ${err.message}`);
        this.docSync?.snapshotBuildFiles(this.workspaceRoot);
      },
    });
    if (watcher.start()) {
      this.watcher = watcher;
    } else {
      this.docSync?.snapshotBuildFiles(this.workspaceRoot);
    }
  }

  private handleWatchedBatch(batch: WatchedBatch): void {
    if (!this.connection || this.connection.isClosed || !this.docSync) return;
    if (this.phase !== 'ready') return;

    const watchedChanges: Array<{ uri: string; type: number }> = [];

    for (const sourceFile of batch.sourceFiles) {
      this.docSync.syncIfOpen(sourceFile);
      watchedChanges.push({
        uri: filePathToUri(sourceFile),
        type: fileExistsType(sourceFile),
      });
    }

    for (const buildFile of batch.buildFiles) {
      watchedChanges.push({
        uri: filePathToUri(buildFile),
        type: fileExistsType(buildFile),
      });
    }

    if (watchedChanges.length > 0) {
      this.connection.sendNotification('workspace/didChangeWatchedFiles', {
        changes: watchedChanges,
      });
    }
  }

  async waitUntilReady(
    timeoutMs = this.config.importTimeoutMs,
    ctx?: RequestContext,
  ): Promise<WorkspaceStatus> {
    if (ctx?.signal?.aborted) {
      throw new Error('Operation was cancelled');
    }

    const onProgress = ctx?.onProgress;
    if (onProgress) {
      this.progressListeners.add(onProgress);
    }

    try {
      if (this.phase === 'stopped') {
        onProgress?.(`Starting kotlin-lsp for ${path.basename(this.workspaceRoot)}`);
        await this.start();
      } else if (this.startPromise) {
        await this.startPromise;
      }

      if (this.phase === 'ready' || this.phase === 'error' || this.phase === 'stopped') {
        return this.status();
      }

      return await new Promise<WorkspaceStatus>((resolve, reject) => {
        let onAbort: (() => void) | undefined;
        const cleanup = (): void => {
          clearTimeout(timer);
          this.readyResolvers = this.readyResolvers.filter((fn) => fn !== onReady);
          if (onAbort && ctx?.signal) {
            ctx.signal.removeEventListener('abort', onAbort);
          }
        };

        const timer = setTimeout(() => {
          cleanup();
          resolve(this.status());
        }, timeoutMs);
        timer.unref();

        const onReady = (st: WorkspaceStatus): void => {
          cleanup();
          resolve(st);
        };

        if (ctx?.signal) {
          onAbort = () => {
            cleanup();
            reject(new Error('Workspace readiness wait was cancelled'));
          };
          if (ctx.signal.aborted) {
            onAbort();
            return;
          }
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        }

        this.readyResolvers.push(onReady);
      });
    } finally {
      if (onProgress) {
        this.progressListeners.delete(onProgress);
      }
    }
  }

  async stop(): Promise<void> {
    this.clearIdleReadyTimer();
    this.watcher?.stop();
    this.watcher = undefined;
    this.phase = 'stopped';
    this.resolveReadyWaiters();

    const connection = this.connection;
    const child = this.child;
    this.connection = undefined;
    this.child = undefined;

    if (this.docSync) {
      try {
        this.docSync.closeAll();
      } catch {
        // Ignore close errors during shutdown.
      }
      this.docSync = undefined;
    }

    if (connection && !connection.isClosed) {
      try {
        await connection.sendRequest('shutdown', null, 3_000);
        connection.sendNotification('exit');
      } catch {
        // Proceed to terminate child if shutdown times out.
      }
      connection.close();
    }

    if (child && child.exitCode === null && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      // When using lsp-router, closing stdin lets the router exit cleanly in milliseconds while
      // the shared daemon stays warm for sibling clients until its `--idle-timeout`.
      if (!this.usingRouter) {
        child.kill('SIGTERM');
      }
      await waitForProcessExit(child, KILL_GRACE_MS);
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
    }
  }

  async reloadWorkspace(ctx?: RequestContext): Promise<WorkspaceStatus> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    this.phase = 'importing';
    this.sawImportEvent = false;
    this.importFinished = false;
    this.importWarningCollector.reset();
    try {
      await conn.sendRequest(
        'workspace/executeCommand',
        { command: 'reloadWorkspace', arguments: [] },
        this.config.requestTimeoutMs,
        ctx?.signal,
      );
      this.scheduleIdleReadyCheck();
      return await this.waitUntilReady(this.config.importTimeoutMs, ctx);
    } catch {
      // Fall back to a clean restart if reloadWorkspace command isn't registered.
      await this.stop();
      await this.start();
      return this.waitUntilReady(this.config.importTimeoutMs, ctx);
    }
  }

  async clearCacheAndRestart(ctx?: RequestContext): Promise<WorkspaceStatus> {
    const knownIndexDir = this.indexDir;
    await this.stop();

    if (knownIndexDir && fs.existsSync(knownIndexDir)) {
      if (!isSafeCacheDirToDelete(knownIndexDir, this.config.cacheDir)) {
        throw new Error(
          `Refusing to delete unexpected index directory outside JetBrains/kotlin-intel cache: ${knownIndexDir}`,
        );
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          fs.rmSync(knownIndexDir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(250);
        }
      }
    }

    await this.start();
    return this.waitUntilReady(this.config.importTimeoutMs, ctx);
  }

  async getDiagnostics(
    files: readonly string[],
    options: DiagnosticsOptions = {},
    ctx?: RequestContext,
  ): Promise<DiagnosticResult[]> {
    const conn = await this.requireReadyConnection(options.waitForReadyMs, ctx);
    const minLevel = SEVERITY_ORDER[options.minSeverity ?? 'hint'];
    const results: DiagnosticResult[] = [];

    for (const file of files) {
      if (ctx?.signal?.aborted) {
        throw new Error('Diagnostics request was cancelled');
      }
      const synced = this.docSync!.ensureSynced(file);
      let rawDiagnostics: LspDiagnostic[] = [];

      try {
        const report = await conn.sendRequest<{
          kind?: string;
          items?: LspDiagnostic[];
        }>(
          'textDocument/diagnostic',
          { textDocument: { uri: synced.uri } },
          this.config.requestTimeoutMs,
          ctx?.signal,
        );
        if (report && Array.isArray(report.items)) {
          rawDiagnostics = report.items;
        } else {
          rawDiagnostics = this.publishedDiagnostics.get(synced.uri) ?? [];
        }
      } catch (error) {
        if (error instanceof JsonRpcResponseError && error.code === -32601) {
          rawDiagnostics = this.publishedDiagnostics.get(synced.uri) ?? [];
        } else {
          throw error;
        }
      }

      const items = rawDiagnostics
        .map((diag) => this.convertDiagnostic(synced.path, diag, options.includeRelated ?? false))
        .filter((item) => SEVERITY_ORDER[item.severity] <= minLevel);

      results.push({
        path: uriToDisplayPath(synced.uri, this.workspaceRoot),
        diagnostics: items,
      });
    }

    return results;
  }

  async getHover(location: FilePosition, ctx?: RequestContext): Promise<HoverResult | null> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    const synced = this.docSync!.ensureSynced(location.path);

    const raw = await conn.sendRequest<{
      contents?: unknown;
      range?: LspRange;
    } | null>(
      'textDocument/hover',
      {
        textDocument: { uri: synced.uri },
        position: toLspPosition(location),
      },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!raw || raw.contents === undefined || raw.contents === null) return null;
    const formatted = formatHoverContents(raw.contents).trim();
    if (!formatted) return null;

    return {
      contents: formatted,
      ...(raw.range ? { range: fromLspRange(raw.range) } : {}),
    };
  }

  async getDefinitions(location: FilePosition, ctx?: RequestContext): Promise<SymbolLocation[]> {
    return this.queryLocations('textDocument/definition', location, ctx);
  }

  async getTypeDefinitions(
    location: FilePosition,
    ctx?: RequestContext,
  ): Promise<SymbolLocation[]> {
    return this.queryLocations('textDocument/typeDefinition', location, ctx);
  }

  async getImplementations(
    location: FilePosition,
    ctx?: RequestContext,
  ): Promise<SymbolLocation[]> {
    return this.queryLocations('textDocument/implementation', location, ctx);
  }

  async getReferences(
    location: FilePosition,
    includeDeclaration = false,
    ctx?: RequestContext,
  ): Promise<SymbolLocation[]> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    this.docSync!.syncAllOpenDocuments();
    const synced = this.docSync!.ensureSynced(location.path);

    const raw = await conn.sendRequest<LspLocation[] | null>(
      'textDocument/references',
      {
        textDocument: { uri: synced.uri },
        position: toLspPosition(location),
        context: { includeDeclaration },
      },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!Array.isArray(raw)) return [];
    return raw.map((loc) => this.convertLocation(loc));
  }

  async getDocumentSymbols(file: string, ctx?: RequestContext): Promise<DocumentSymbolItem[]> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    const synced = this.docSync!.ensureSynced(file);

    const raw = await conn.sendRequest<Array<LspDocumentSymbol | LspSymbolInformation> | null>(
      'textDocument/documentSymbol',
      { textDocument: { uri: synced.uri } },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!Array.isArray(raw)) return [];
    return raw.map((item) => convertDocumentSymbol(item));
  }

  async searchWorkspaceSymbols(
    query: string,
    limit = 50,
    ctx?: RequestContext,
  ): Promise<WorkspaceSymbolItem[]> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    this.docSync!.syncAllOpenDocuments();

    const raw = await conn.sendRequest<LspSymbolInformation[] | null>(
      'workspace/symbol',
      { query },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!Array.isArray(raw)) return [];
    const mapped = raw.map((item) => ({
      name: item.name,
      kind: SYMBOL_KIND_NAMES[item.kind] ?? `kind(${item.kind})`,
      ...(item.containerName ? { containerName: item.containerName } : {}),
      location: this.convertLocation(item.location),
    }));
    // Prefer project files over external JAR/KLIB library symbols when truncating to `limit`.
    mapped.sort((a, b) => {
      const aExternal = a.location.uri.startsWith('file://') ? 0 : 1;
      const bExternal = b.location.uri.startsWith('file://') ? 0 : 1;
      return aExternal - bExternal;
    });
    return mapped.slice(0, Math.max(1, limit));
  }

  async getCodeActions(
    file: string,
    range: LineRange,
    ctx?: RequestContext,
  ): Promise<CodeActionItem[]> {
    const actions = await this.fetchRawCodeActions(file, range, ctx);
    return actions.map((action) => ({
      title: action.title,
      ...(action.kind ? { kind: action.kind } : {}),
      ...(action.isPreferred !== undefined ? { isPreferred: action.isPreferred } : {}),
    }));
  }

  async applyCodeAction(
    file: string,
    range: LineRange,
    title: string,
    ctx?: RequestContext,
  ): Promise<AppliedCodeActionResult> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    const actions = await this.fetchRawCodeActions(file, range, ctx);
    const matched = actions.find((a) => a.title === title);
    if (!matched) {
      return {
        title,
        applied: false,
        changedFiles: [],
        message: `Code action '${title}' not found at ${file}:${range.startLine}`,
      };
    }

    let resolved = matched;
    if (!resolved.edit && resolved.data !== undefined) {
      try {
        resolved = await conn.sendRequest<LspCodeAction>(
          'codeAction/resolve',
          resolved,
          this.config.requestTimeoutMs,
          ctx?.signal,
        );
      } catch {
        // Continue with command fallback if resolve isn't supported.
      }
    }

    if (resolved.edit) {
      const changedFiles = applyWorkspaceEditToDisk(resolved.edit, this.workspaceRoot);
      this.docSync!.syncAllOpenDocuments();
      return {
        title: resolved.title,
        applied: true,
        changedFiles,
      };
    }

    if (resolved.command) {
      this.allowServerApplyEdit = true;
      try {
        await conn.sendRequest(
          'workspace/executeCommand',
          {
            command: resolved.command.command,
            arguments: resolved.command.arguments ?? [],
          },
          this.config.requestTimeoutMs,
          ctx?.signal,
        );
      } finally {
        this.allowServerApplyEdit = false;
      }
      this.docSync!.syncAllOpenDocuments();
      return {
        title: resolved.title,
        applied: true,
        changedFiles: [uriToDisplayPath(filePathToUri(file), this.workspaceRoot)],
      };
    }

    return {
      title: resolved.title,
      applied: false,
      changedFiles: [],
      message: 'Code action did not provide an edit or executable command',
    };
  }

  async renameSymbol(
    location: FilePosition,
    newName: string,
    options: { readonly dryRun?: boolean } = {},
    ctx?: RequestContext,
  ): Promise<RenameResult> {
    const trimmedName = newName.trim();
    if (!trimmedName) {
      throw new Error('newName must be a non-empty identifier');
    }
    const dryRun = options.dryRun ?? true;
    const conn = await this.requireReadyConnection(undefined, ctx);
    this.docSync!.syncAllOpenDocuments();
    const synced = this.docSync!.ensureSynced(location.path);
    const pos = toLspPosition(location);

    // Check prepareRename when supported so invalid targets fail fast with a clear reason.
    try {
      const prep = await conn.sendRequest<unknown>(
        'textDocument/prepareRename',
        { textDocument: { uri: synced.uri }, position: pos },
        this.config.requestTimeoutMs,
        ctx?.signal,
      );
      if (prep === null) {
        return {
          newName: trimmedName,
          dryRun,
          applied: false,
          totalEdits: 0,
          files: [],
          message: `Symbol at ${location.path}:${location.line}:${location.column} cannot be renamed.`,
        };
      }
    } catch (error) {
      if (!(error instanceof JsonRpcResponseError && error.code === -32601)) {
        throw error;
      }
    }

    const edit = await conn.sendRequest<LspWorkspaceEdit | null>(
      'textDocument/rename',
      {
        textDocument: { uri: synced.uri },
        position: pos,
        newName: trimmedName,
      },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!edit) {
      return {
        newName: trimmedName,
        dryRun,
        applied: false,
        totalEdits: 0,
        files: [],
        message: 'Rename produced no workspace edits.',
      };
    }

    const summary = summarizeWorkspaceEdit(edit, this.workspaceRoot);
    const totalEdits = summary.reduce((sum, f) => sum + f.editCount, 0);

    if (dryRun) {
      return {
        newName: trimmedName,
        dryRun: true,
        applied: false,
        totalEdits,
        files: summary,
      };
    }

    applyWorkspaceEditToDisk(edit, this.workspaceRoot);
    this.docSync!.syncAllOpenDocuments();
    return {
      newName: trimmedName,
      dryRun: false,
      applied: true,
      totalEdits,
      files: summary,
    };
  }

  async decompile(uri: string, ctx?: RequestContext): Promise<DecompiledDocument | null> {
    assertDecompilableUri(uri);
    const conn = await this.requireReadyConnection(undefined, ctx);
    const result = await conn.sendRequest<{ code?: string; language?: string } | null>(
      'workspace/executeCommand',
      { command: 'decompile', arguments: [uri] },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!result || typeof result.code !== 'string') return null;
    return {
      uri,
      language: typeof result.language === 'string' ? result.language : 'kotlin',
      code: result.code,
    };
  }

  async getCallHierarchy(
    location: FilePosition,
    direction: 'incoming' | 'outgoing',
    ctx?: RequestContext,
  ): Promise<CallHierarchyItem[]> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    this.docSync!.syncAllOpenDocuments();
    const synced = this.docSync!.ensureSynced(location.path);

    const prepared = await conn.sendRequest<LspCallHierarchyItem[] | null>(
      'textDocument/prepareCallHierarchy',
      {
        textDocument: { uri: synced.uri },
        position: toLspPosition(location),
      },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!Array.isArray(prepared) || prepared.length === 0) return [];
    const rootItem = prepared[0]!;

    if (direction === 'incoming') {
      const calls = await conn.sendRequest<
        Array<{ from: LspCallHierarchyItem; fromRanges: LspRange[] }> | null
      >(
        'callHierarchy/incomingCalls',
        { item: rootItem },
        this.config.requestTimeoutMs,
        ctx?.signal,
      );
      if (!Array.isArray(calls)) return [];
      return calls.map((call) => ({
        name: call.from.name,
        kind: SYMBOL_KIND_NAMES[call.from.kind] ?? `kind(${call.from.kind})`,
        ...(call.from.detail ? { detail: call.from.detail } : {}),
        location: this.convertLocation({
          uri: call.from.uri,
          range: call.from.selectionRange ?? call.from.range,
        }),
        callSites: call.fromRanges.map(fromLspRange),
      }));
    }

    const calls = await conn.sendRequest<
      Array<{ to: LspCallHierarchyItem; fromRanges: LspRange[] }> | null
    >(
      'callHierarchy/outgoingCalls',
      { item: rootItem },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );
    if (!Array.isArray(calls)) return [];
    return calls.map((call) => ({
      name: call.to.name,
      kind: SYMBOL_KIND_NAMES[call.to.kind] ?? `kind(${call.to.kind})`,
      ...(call.to.detail ? { detail: call.to.detail } : {}),
      location: this.convertLocation({
        uri: call.to.uri,
        range: call.to.selectionRange ?? call.to.range,
      }),
      callSites: call.fromRanges.map(fromLspRange),
    }));
  }

  private async fetchRawCodeActions(
    file: string,
    range: LineRange,
    ctx?: RequestContext,
  ): Promise<LspCodeAction[]> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    const synced = this.docSync!.ensureSynced(file);

    // Fetch current diagnostics in range so quick fixes tied to diagnostics are included.
    let rangeDiagnostics: LspDiagnostic[] = [];
    try {
      const report = await conn.sendRequest<{ items?: LspDiagnostic[] }>(
        'textDocument/diagnostic',
        { textDocument: { uri: synced.uri } },
        this.config.requestTimeoutMs,
        ctx?.signal,
      );
      if (Array.isArray(report?.items)) {
        rangeDiagnostics = report.items.filter((d) =>
          rangesOverlap1Based(fromLspRange(d.range), range),
        );
      }
    } catch {
      // Proceed without diagnostics context.
    }

    const raw = await conn.sendRequest<Array<LspCodeAction | Record<string, unknown>> | null>(
      'textDocument/codeAction',
      {
        textDocument: { uri: synced.uri },
        range: toLspRange(range),
        context: { diagnostics: rangeDiagnostics },
      },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is LspCodeAction => typeof item['title'] === 'string');
  }

  private async queryLocations(
    method: string,
    location: FilePosition,
    ctx?: RequestContext,
  ): Promise<SymbolLocation[]> {
    const conn = await this.requireReadyConnection(undefined, ctx);
    this.docSync!.syncAllOpenDocuments();
    const synced = this.docSync!.ensureSynced(location.path);

    const raw = await conn.sendRequest<
      LspLocation | LspLocation[] | LspLocationLink[] | null
    >(
      method,
      {
        textDocument: { uri: synced.uri },
        position: toLspPosition(location),
      },
      this.config.requestTimeoutMs,
      ctx?.signal,
    );

    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : [raw];
    return list.map((item) => {
      if ('targetUri' in item) {
        return this.convertLocation({
          uri: item.targetUri,
          range: item.targetSelectionRange ?? item.targetRange,
        });
      }
      return this.convertLocation(item);
    });
  }

  private async requireReadyConnection(
    waitBudgetMs?: number,
    ctx?: RequestContext,
  ): Promise<LspConnection> {
    if (ctx?.signal?.aborted) {
      throw new Error('Request was cancelled');
    }

    if (
      this.phase === 'stopped' ||
      this.phase === 'error' ||
      !this.connection ||
      this.connection.isClosed
    ) {
      await this.start();
    }

    const status = await this.waitUntilReady(waitBudgetMs ?? this.config.importTimeoutMs, ctx);
    if (status.phase === 'error') {
      throw new Error(status.error ?? 'kotlin-lsp entered an error state');
    }

    // When the native file watcher is active, flush any debounced events immediately instead of
    // walking the workspace synchronously on every tool call. Fall back to polling otherwise.
    if (this.watcher?.isActive()) {
      this.watcher.flushNow();
    } else {
      const changedBuildFiles = this.docSync!.detectChangedBuildFiles(this.workspaceRoot);
      if (changedBuildFiles.length > 0 && this.connection && !this.connection.isClosed) {
        this.connection.sendNotification('workspace/didChangeWatchedFiles', {
          changes: changedBuildFiles.map((file) => ({
            uri: filePathToUri(file),
            type: fileExistsType(file),
          })),
        });
      }
    }

    if (!this.connection || this.connection.isClosed) {
      throw new Error('kotlin-lsp connection is closed');
    }
    return this.connection;
  }

  private registerServerHandlers(connection: LspConnection): void {
    connection.onRequest('window/workDoneProgress/create', () => null);
    connection.onRequest('client/registerCapability', () => null);
    connection.onRequest('client/unregisterCapability', () => null);
    connection.onRequest('window/showMessageRequest', () => null);
    connection.onRequest('workspace/diagnostic/refresh', () => null);
    connection.onRequest('workspace/workspaceFolders', () => [
      {
        uri: filePathToUri(this.workspaceRoot),
        name: path.basename(this.workspaceRoot),
      },
    ]);
    connection.onRequest('workspace/configuration', (params) => {
      const items = (params as { items?: unknown[] } | undefined)?.items;
      return Array.isArray(items) ? items.map(() => ({})) : [];
    });
    connection.onRequest('workspace/applyEdit', (params) => {
      if (!this.allowServerApplyEdit) {
        return {
          applied: false,
          failureReason: 'Server-initiated edits are only allowed during explicit apply_code_action calls',
        };
      }
      const edit = (params as { edit?: LspWorkspaceEdit } | undefined)?.edit;
      if (!edit) return { applied: false };
      applyWorkspaceEditToDisk(edit, this.workspaceRoot);
      return { applied: true };
    });

    connection.onNotification('intellij/importLog', (params) => {
      const payload = params as {
        message?: string;
        started?: boolean;
        succeeded?: boolean;
        failed?: boolean;
        tool?: string;
      };
      this.sawImportEvent = true;
      if (payload.started) {
        this.phase = 'importing';
        this.importWarningCollector.reset();
        this.clearIdleReadyTimer();
      }
      if (typeof payload.message === 'string') {
        for (const line of payload.message.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) {
            this.appendLog(trimmed);
            this.importWarningCollector.pushLine(trimmed);
          }
        }
      }
      if (payload.failed) {
        this.lastError = `${payload.tool ?? 'Build'} import failed (check recentImportLogs)`;
      }
    });

    connection.onNotification('intellij/workspaceImportState', (params) => {
      const payload = params as { phase?: string; state?: string };
      const state = (payload.phase ?? payload.state ?? '').toUpperCase();
      this.sawImportEvent = true;
      if (state === 'FINISHED' || state === 'DONE' || state === 'READY') {
        this.importFinished = true;
        // `FINISHED` fires when Gradle/Maven import ends, often *before* the `Indexing`
        // `$/progress` token completes. Wait for all active progress tokens to drain + settle.
        if (this.activeProgressTokens.size === 0) {
          this.scheduleIdleReadyCheck(POST_IMPORT_SETTLE_MS);
        }
      } else if (state === 'STARTED' || state === 'IN_PROGRESS' || state === 'IMPORTING') {
        this.importFinished = false;
        this.phase = 'importing';
        this.clearIdleReadyTimer();
      }
    });

    connection.onNotification('intellij/workspaceImportStatus', (params) => {
      const payload = params as { status?: string; phase?: string };
      const state = (payload.status ?? payload.phase ?? '').toUpperCase();
      if (state === 'FINISHED' || state === 'READY') {
        this.importFinished = true;
        if (this.activeProgressTokens.size === 0) {
          this.scheduleIdleReadyCheck(POST_IMPORT_SETTLE_MS);
        }
      }
    });

    connection.onNotification('$/progress', (params) => {
      const payload = params as {
        token?: string | number;
        value?: { kind?: string; title?: string; message?: string };
      };
      if (payload.token === undefined || !payload.value?.kind) return;
      const tokenKey = String(payload.token);
      if (payload.value.kind === 'begin') {
        this.activeProgressTokens.add(tokenKey);
        if (payload.value.title) {
          this.appendLog(`[progress] ${payload.value.title}`);
          this.emitProgress(payload.value.title);
        }
        this.clearIdleReadyTimer();
      } else if (payload.value.kind === 'report') {
        if (payload.value.message) {
          this.emitProgress(payload.value.message);
        }
      } else if (payload.value.kind === 'end') {
        this.activeProgressTokens.delete(tokenKey);
        if (this.activeProgressTokens.size === 0 && this.phase === 'importing') {
          this.scheduleIdleReadyCheck(
            this.importFinished ? POST_IMPORT_SETTLE_MS : IDLE_IMPORT_GRACE_MS,
          );
        }
      }
    });

    connection.onNotification('textDocument/publishDiagnostics', (params) => {
      const payload = params as { uri?: string; diagnostics?: LspDiagnostic[] };
      if (typeof payload.uri === 'string' && Array.isArray(payload.diagnostics)) {
        this.publishedDiagnostics.set(payload.uri, payload.diagnostics);
      }
    });
  }

  private buildInitializationOptions(workspaceUri: string): Record<string, unknown> {
    const options: Record<string, unknown> = {
      importInspectionProfile: true,
    };

    if (this.workspace.buildTool !== 'unknown') {
      const projectEntry: Record<string, unknown> = {
        type: this.workspace.buildTool,
        path: workspaceUri,
        downloadAdditionalArtifacts: this.config.downloadAdditionalArtifacts,
        offline: this.config.offline,
      };
      if (this.workspace.javaHome) {
        projectEntry['java-home'] = this.workspace.javaHome;
      }
      options['projects'] = [projectEntry];
    }

    if (this.workspace.javaHome) {
      options['defaultSdk'] = this.workspace.javaHome;
    }

    return options;
  }

  private markReady(): void {
    this.clearIdleReadyTimer();
    if (this.phase === 'stopped' || this.phase === 'error') return;
    this.phase = 'ready';
    this.resolveReadyWaiters();
  }

  private scheduleIdleReadyCheck(customDelayMs?: number): void {
    this.clearIdleReadyTimer();
    if (this.phase !== 'importing') return;

    const delayMs =
      customDelayMs ?? (this.sawImportEvent ? 1_500 : IDLE_IMPORT_GRACE_MS);
    this.idleReadyTimer = setTimeout(() => {
      this.idleReadyTimer = undefined;
      if (this.phase === 'importing' && this.activeProgressTokens.size === 0) {
        this.markReady();
      }
    }, delayMs);
    this.idleReadyTimer.unref();
  }

  private clearIdleReadyTimer(): void {
    if (this.idleReadyTimer) {
      clearTimeout(this.idleReadyTimer);
      this.idleReadyTimer = undefined;
    }
  }

  private resolveReadyWaiters(): void {
    if (this.readyResolvers.length === 0) return;
    const snapshot = this.status();
    const waiters = this.readyResolvers;
    this.readyResolvers = [];
    for (const resolve of waiters) {
      resolve(snapshot);
    }
  }

  private appendLog(line: string): void {
    this.recentImportLogs.push(line);
    if (this.recentImportLogs.length > MAX_IMPORT_LOG_LINES) {
      this.recentImportLogs.splice(0, this.recentImportLogs.length - MAX_IMPORT_LOG_LINES);
    }
  }

  private emitProgress(message: string): void {
    for (const listener of this.progressListeners) {
      try {
        listener(message);
      } catch {
        // Never fail server notifications due to a progress observer.
      }
    }
  }

  private convertDiagnostic(
    filePath: string,
    diag: LspDiagnostic,
    includeRelated: boolean,
  ): DiagnosticItem {
    const severity = convertSeverity(diag.severity);
    const displayPath = uriToDisplayPath(filePathToUri(filePath), this.workspaceRoot);
    const range = fromLspRange(diag.range);

    let related: RelatedDiagnostic[] | undefined;
    if (includeRelated && Array.isArray(diag.relatedInformation) && diag.relatedInformation.length > 0) {
      related = diag.relatedInformation.map((rel) => ({
        path: uriToDisplayPath(rel.location.uri, this.workspaceRoot),
        line: rel.location.range.start.line + 1,
        column: rel.location.range.start.character + 1,
        message: rel.message,
      }));
    }

    return {
      path: displayPath,
      line: range.startLine,
      column: range.startColumn ?? 1,
      endLine: range.endLine,
      endColumn: range.endColumn ?? 1,
      severity,
      message: diag.message,
      ...(diag.code !== undefined ? { code: String(diag.code) } : {}),
      ...(diag.source ? { source: diag.source } : {}),
      ...(related ? { related } : {}),
    };
  }

  private convertLocation(loc: LspLocation): SymbolLocation {
    const range = fromLspRange(loc.range);
    const preview = readLinePreview(loc.uri, range.startLine);
    return {
      path: uriToDisplayPath(loc.uri, this.workspaceRoot),
      uri: loc.uri,
      line: range.startLine,
      column: range.startColumn ?? 1,
      endLine: range.endLine,
      ...(range.endColumn !== undefined ? { endColumn: range.endColumn } : {}),
      ...(preview !== undefined ? { preview } : {}),
    };
  }
}

function buildClientCapabilities(): Record<string, unknown> {
  return {
    general: {
      positionEncodings: ['utf-16'],
    },
    window: {
      workDoneProgress: true,
    },
    workspace: {
      applyEdit: true,
      workspaceFolders: true,
      configuration: true,
      diagnostics: { refreshSupport: true },
      didChangeWatchedFiles: { dynamicRegistration: false },
      symbol: { dynamicRegistration: false },
    },
    textDocument: {
      synchronization: {
        dynamicRegistration: true,
        didSave: true,
      },
      diagnostic: {
        dynamicRegistration: true,
        relatedDocumentSupport: true,
      },
      hover: {
        dynamicRegistration: false,
        contentFormat: ['markdown', 'plaintext'],
      },
      definition: {
        dynamicRegistration: false,
        linkSupport: true,
      },
      typeDefinition: {
        dynamicRegistration: false,
        linkSupport: true,
      },
      implementation: {
        dynamicRegistration: false,
        linkSupport: true,
      },
      references: {
        dynamicRegistration: false,
      },
      documentSymbol: {
        dynamicRegistration: false,
        hierarchicalDocumentSymbolSupport: true,
      },
      codeAction: {
        dynamicRegistration: false,
        codeActionLiteralSupport: {
          codeActionKind: {
            valueSet: [
              'quickfix',
              'refactor',
              'refactor.extract',
              'refactor.inline',
              'refactor.rewrite',
              'source',
              'source.organizeImports',
              'source.fixAll',
            ],
          },
        },
        resolveSupport: {
          properties: ['edit'],
        },
      },
      callHierarchy: {
        dynamicRegistration: false,
      },
      rename: {
        dynamicRegistration: false,
        prepareSupport: true,
      },
    },
  };
}

function toLspPosition(location: FilePosition): LspPosition {
  return {
    line: Math.max(0, location.line - 1),
    character: Math.max(0, location.column - 1),
  };
}

function toLspRange(range: LineRange): LspRange {
  return {
    start: {
      line: Math.max(0, range.startLine - 1),
      character: Math.max(0, (range.startColumn ?? 1) - 1),
    },
    end: {
      line: Math.max(0, range.endLine - 1),
      character: range.endColumn !== undefined ? Math.max(0, range.endColumn - 1) : 10_000,
    },
  };
}

function fromLspRange(range: LspRange): LineRange {
  return {
    startLine: range.start.line + 1,
    startColumn: range.start.character + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.character + 1,
  };
}

function rangesOverlap1Based(a: LineRange, b: LineRange): boolean {
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

function convertSeverity(lspSeverity: number | undefined): DiagnosticSeverity {
  switch (lspSeverity) {
    case 1:
      return 'error';
    case 2:
      return 'warning';
    case 3:
      return 'info';
    case 4:
      return 'hint';
    default:
      return 'info';
  }
}

function formatHoverContents(contents: unknown): string {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    return contents.map(formatHoverContents).filter(Boolean).join('\n\n');
  }
  if (typeof contents === 'object' && contents !== null) {
    const record = contents as Record<string, unknown>;
    if (typeof record['value'] === 'string') {
      if (typeof record['language'] === 'string') {
        return `\`\`\`${record['language']}\n${record['value']}\n\`\`\``;
      }
      return record['value'];
    }
  }
  return '';
}

function convertDocumentSymbol(
  item: LspDocumentSymbol | LspSymbolInformation,
): DocumentSymbolItem {
  if ('range' in item) {
    const children = item.children?.map(convertDocumentSymbol);
    return {
      name: item.name,
      kind: SYMBOL_KIND_NAMES[item.kind] ?? `kind(${item.kind})`,
      ...(item.detail ? { detail: item.detail } : {}),
      line: item.range.start.line + 1,
      endLine: item.range.end.line + 1,
      ...(children && children.length > 0 ? { children } : {}),
    };
  }
  return {
    name: item.name,
    kind: SYMBOL_KIND_NAMES[item.kind] ?? `kind(${item.kind})`,
    line: item.location.range.start.line + 1,
    endLine: item.location.range.end.line + 1,
  };
}

const MAX_PREVIEW_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB

function readLinePreview(uri: string, line1Based: number): string | undefined {
  if (!uri.startsWith('file://') || line1Based < 1) return undefined;
  let fd: number | undefined;
  try {
    const absPath = fileURLToPath(uri);
    fd = fs.openSync(absPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_PREVIEW_FILE_BYTES) return undefined;
    const lines = fs.readFileSync(fd, 'utf8').split(/\r?\n/);
    const line = lines[line1Based - 1];
    return line !== undefined ? line.trim() : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function collectWorkspaceEditsByUri(edit: LspWorkspaceEdit): Map<string, LspTextEdit[]> {
  const editsByUri = new Map<string, LspTextEdit[]>();

  if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      editsByUri.set(uri, [...(editsByUri.get(uri) ?? []), ...edits]);
    }
  }

  if (Array.isArray(edit.documentChanges)) {
    for (const change of edit.documentChanges) {
      if ('textDocument' in change && 'edits' in change) {
        const docEdit = change as LspTextDocumentEdit;
        const uri = docEdit.textDocument.uri;
        editsByUri.set(uri, [...(editsByUri.get(uri) ?? []), ...docEdit.edits]);
      }
    }
  }

  return editsByUri;
}

export function summarizeWorkspaceEdit(
  edit: LspWorkspaceEdit,
  workspaceRoot: string,
): RenameFileSummary[] {
  const editsByUri = collectWorkspaceEditsByUri(edit);
  const result: RenameFileSummary[] = [];
  for (const [uri, edits] of editsByUri) {
    if (!uri.startsWith('file://') || edits.length === 0) continue;
    assertWithinWorkspace(fileURLToPath(uri), workspaceRoot);
    result.push({
      path: uriToDisplayPath(uri, workspaceRoot),
      editCount: edits.length,
    });
  }
  return result;
}

export function assertWithinWorkspace(filePath: string, workspaceRoot: string): string {
  const canonicalRoot = fs.realpathSync.native(path.resolve(workspaceRoot));
  const resolvedTarget = path.resolve(filePath);
  let canonicalTarget: string;
  try {
    canonicalTarget = fs.realpathSync.native(resolvedTarget);
  } catch {
    const parent = fs.realpathSync.native(path.dirname(resolvedTarget));
    canonicalTarget = path.join(parent, path.basename(resolvedTarget));
  }

  const rel = path.relative(canonicalRoot, canonicalTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing to modify file outside workspace root (${canonicalRoot}): ${canonicalTarget}`,
    );
  }
  return canonicalTarget;
}

export function assertDecompilableUri(uri: string): void {
  const allowedSchemes = ['jar:', 'jrt:', 'zip:', 'zipfile:', 'klib:', 'decompiled:'];
  const lower = uri.trim().toLowerCase();
  if (!allowedSchemes.some((scheme) => lower.startsWith(scheme))) {
    throw new Error(
      `Unsupported URI scheme for decompile: '${uri}'. Only library archive URIs (${allowedSchemes.join(', ')}) are permitted.`,
    );
  }
}

export function isSafeCacheDirToDelete(
  targetDir: string,
  brokerCacheDir: string,
  homeDir: string = os.homedir(),
): boolean {
  if (!path.isAbsolute(targetDir)) return false;
  const canonicalTarget = (() => {
    try {
      return fs.realpathSync.native(targetDir);
    } catch {
      return path.resolve(targetDir);
    }
  })();

  const allowedParents = [
    path.join(homeDir, 'Library', 'Caches', 'JetBrains', 'IntelliJServer'),
    path.join(homeDir, '.cache', 'JetBrains', 'IntelliJServer'),
    path.join(homeDir, 'AppData', 'Local', 'JetBrains', 'IntelliJServer'),
    brokerCacheDir,
  ];
  const xdgCache = process.env['XDG_CACHE_HOME']?.trim();
  if (xdgCache) {
    allowedParents.push(path.join(xdgCache, 'JetBrains', 'IntelliJServer'));
  }

  const canonicalManagedBinaries = (() => {
    const binariesDir = path.join(brokerCacheDir, 'kotlin-lsp');
    try {
      return fs.realpathSync.native(binariesDir);
    } catch {
      return path.resolve(binariesDir);
    }
  })();
  const relToManagedBinaries = path.relative(canonicalManagedBinaries, canonicalTarget);
  if (
    relToManagedBinaries === '' ||
    (!relToManagedBinaries.startsWith('..') && !path.isAbsolute(relToManagedBinaries))
  ) {
    return false;
  }

  for (const parent of allowedParents) {
    const canonicalParent = (() => {
      try {
        return fs.realpathSync.native(parent);
      } catch {
        return path.resolve(parent);
      }
    })();
    const rel = path.relative(canonicalParent, canonicalTarget);
    // Must be strictly inside an allowed cache parent (never the parent itself or outside).
    if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return true;
    }
  }
  return false;
}

export function applyWorkspaceEditToDisk(
  edit: LspWorkspaceEdit,
  workspaceRoot: string,
): string[] {
  const editsByUri = collectWorkspaceEditsByUri(edit);

  // Pre-validate every target path is strictly inside `workspaceRoot` BEFORE probing file type
  // so external paths always fail uniformly without disclosing host filesystem existence.
  const validated: Array<{ uri: string; absPath: string; edits: LspTextEdit[] }> = [];
  for (const [uri, edits] of editsByUri) {
    if (!uri.startsWith('file://') || edits.length === 0) continue;
    const rawPath = fileURLToPath(uri);
    const absPath = assertWithinWorkspace(rawPath, workspaceRoot);
    const lstat = fs.lstatSync(rawPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error(`Refusing to modify non-regular file or symlink: ${rawPath}`);
    }
    validated.push({ uri, absPath, edits });
  }

  const changedFiles: string[] = [];
  for (const { uri, absPath, edits } of validated) {
    const original = fs.readFileSync(absPath, 'utf8');
    const updated = applyTextEdits(original, edits);
    if (updated !== original) {
      const mode = fs.lstatSync(absPath).mode;
      const suffix = crypto.randomBytes(6).toString('hex');
      const tmpPath = `${absPath}.kt-intel-tmp-${suffix}`;
      try {
        fs.writeFileSync(tmpPath, updated, { encoding: 'utf8', mode, flag: 'wx' });
        assertWithinWorkspace(absPath, workspaceRoot);
        fs.renameSync(tmpPath, absPath);
      } catch (error) {
        fs.rmSync(tmpPath, { force: true });
        throw error;
      }
      changedFiles.push(uriToDisplayPath(uri, workspaceRoot));
    }
  }
  return changedFiles;
}

export function applyTextEdits(text: string, edits: readonly LspTextEdit[]): string {
  const lineStarts = computeLineStarts(text);
  const resolved = edits
    .map((e) => ({
      start: positionToOffset(lineStarts, text.length, e.range.start),
      end: positionToOffset(lineStarts, text.length, e.range.end),
      newText: e.newText,
    }))
    // Apply from bottom to top so earlier offsets stay valid.
    .sort((a, b) => b.start - a.start || b.end - a.end);

  let result = text;
  for (const item of resolved) {
    result = result.slice(0, item.start) + item.newText + result.slice(item.end);
  }
  return result;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      starts.push(index + 1);
    }
  }
  return starts;
}

function positionToOffset(
  lineStarts: readonly number[],
  textLength: number,
  pos: LspPosition,
): number {
  const lineIndex = Math.max(0, Math.min(pos.line, lineStarts.length - 1));
  const lineStart = lineStarts[lineIndex] ?? textLength;
  const nextLineStart =
    lineIndex + 1 < lineStarts.length ? (lineStarts[lineIndex + 1] ?? textLength) : textLength;
  return Math.min(lineStart + Math.max(0, pos.character), nextLineStart);
}

function waitForProcessExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function fileExistsType(filePath: string): number {
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    return 2; // LSP FileChangeType.Changed
  } catch {
    return 3; // LSP FileChangeType.Deleted
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
