export type EngineKind = 'kotlin-lsp' | 'analysis-api';

export type WorkspacePhase = 'starting' | 'importing' | 'ready' | 'degraded' | 'error' | 'stopped';

export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

/** 1-based line and column coordinate inside a source file. */
export interface FilePosition {
  readonly path: string;
  readonly line: number;
  readonly column: number;
}

/** 1-based inclusive line range inside a source file. */
export interface LineRange {
  readonly startLine: number;
  readonly startColumn?: number;
  readonly endLine: number;
  readonly endColumn?: number;
}

export interface WorkspaceStatus {
  readonly workspaceRoot: string;
  readonly engine: EngineKind;
  readonly phase: WorkspacePhase;
  readonly indexDir?: string;
  readonly buildTool?: string;
  readonly importWarnings?: readonly string[];
  readonly recentImportLogs: readonly string[];
  readonly error?: string;
}

export interface DiagnosticsOptions {
  readonly minSeverity?: DiagnosticSeverity;
  readonly includeRelated?: boolean;
  readonly waitForReadyMs?: number;
}

export interface RelatedDiagnostic {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface DiagnosticItem {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly severity: DiagnosticSeverity;
  readonly message: string;
  readonly code?: string;
  readonly source?: string;
  readonly related?: readonly RelatedDiagnostic[];
}

export interface DiagnosticResult {
  readonly path: string;
  readonly diagnostics: readonly DiagnosticItem[];
}

export interface HoverResult {
  readonly contents: string;
  readonly range?: LineRange;
}

export interface SymbolLocation {
  readonly path: string;
  readonly uri: string;
  readonly line: number;
  readonly column: number;
  readonly endLine?: number;
  readonly endColumn?: number;
  readonly preview?: string;
}

export interface DocumentSymbolItem {
  readonly name: string;
  readonly kind: string;
  readonly detail?: string;
  readonly line: number;
  readonly endLine: number;
  readonly children?: readonly DocumentSymbolItem[];
}

export interface WorkspaceSymbolItem {
  readonly name: string;
  readonly kind: string;
  readonly containerName?: string;
  readonly location: SymbolLocation;
}

export interface CodeActionItem {
  readonly title: string;
  readonly kind?: string;
  readonly isPreferred?: boolean;
}

export interface AppliedCodeActionResult {
  readonly title: string;
  readonly applied: boolean;
  readonly changedFiles: readonly string[];
  readonly message?: string;
}

export interface CallHierarchyItem {
  readonly name: string;
  readonly kind: string;
  readonly detail?: string;
  readonly location: SymbolLocation;
  readonly callSites: readonly LineRange[];
}

export interface RequestContext {
  readonly signal?: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

export interface DecompiledDocument {
  readonly uri: string;
  readonly language: string;
  readonly code: string;
}

export interface RenameFileSummary {
  readonly path: string;
  readonly editCount: number;
}

export interface RenameResult {
  readonly newName: string;
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly totalEdits: number;
  readonly files: readonly RenameFileSummary[];
  readonly message?: string;
}

export interface IntelEngine {
  readonly kind: EngineKind;
  readonly workspaceRoot: string;

  start(): Promise<void>;
  status(): WorkspaceStatus;
  waitUntilReady(timeoutMs?: number, ctx?: RequestContext): Promise<WorkspaceStatus>;
  stop(): Promise<void>;
  reloadWorkspace(ctx?: RequestContext): Promise<WorkspaceStatus>;
  clearCacheAndRestart(ctx?: RequestContext): Promise<WorkspaceStatus>;

  getDiagnostics(
    files: readonly string[],
    options?: DiagnosticsOptions,
    ctx?: RequestContext,
  ): Promise<DiagnosticResult[]>;
  getHover(location: FilePosition, ctx?: RequestContext): Promise<HoverResult | null>;
  getDefinitions(location: FilePosition, ctx?: RequestContext): Promise<SymbolLocation[]>;
  getTypeDefinitions(location: FilePosition, ctx?: RequestContext): Promise<SymbolLocation[]>;
  getImplementations(location: FilePosition, ctx?: RequestContext): Promise<SymbolLocation[]>;
  getReferences(
    location: FilePosition,
    includeDeclaration?: boolean,
    ctx?: RequestContext,
  ): Promise<SymbolLocation[]>;
  getDocumentSymbols(file: string, ctx?: RequestContext): Promise<DocumentSymbolItem[]>;
  searchWorkspaceSymbols(
    query: string,
    limit?: number,
    ctx?: RequestContext,
  ): Promise<WorkspaceSymbolItem[]>;
  getCodeActions(file: string, range: LineRange, ctx?: RequestContext): Promise<CodeActionItem[]>;
  applyCodeAction(
    file: string,
    range: LineRange,
    title: string,
    ctx?: RequestContext,
  ): Promise<AppliedCodeActionResult>;
  renameSymbol(
    location: FilePosition,
    newName: string,
    options?: { readonly dryRun?: boolean },
    ctx?: RequestContext,
  ): Promise<RenameResult>;
  decompile(uri: string, ctx?: RequestContext): Promise<DecompiledDocument | null>;
  getCallHierarchy(
    location: FilePosition,
    direction: 'incoming' | 'outgoing',
    ctx?: RequestContext,
  ): Promise<CallHierarchyItem[]>;
}
