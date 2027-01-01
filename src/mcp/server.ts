import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as fs from 'node:fs';
import { z } from 'zod';
import { AuditLogger, type AuditCategory } from '../broker/audit.js';
import { loadBrokerConfig, type BrokerConfig } from '../broker/config.js';
import { WorkspacePool } from '../broker/pool.js';
import type { DiagnosticSeverity, RequestContext } from '../engine/types.js';
import { PACKAGE_VERSION } from '../version.js';
import { resolveFilePosition } from '../workspace/position.js';
import { PolicyDeniedError } from '../workspace/resolver.js';
import {
  formatAppliedCodeAction,
  formatCallHierarchy,
  formatCodeActions,
  formatDecompiledDocument,
  formatDiagnostics,
  formatDocumentSymbols,
  formatHover,
  formatLocations,
  formatRenameResult,
  formatWorkspaceStatuses,
  formatWorkspaceSymbols,
} from './formatters.js';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const POSITION_SCHEMA = {
  path: z.string().min(1).describe('Path to the Kotlin/Java source file'),
  line: z.number().int().min(1).describe('1-based line number'),
  column: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('1-based column number (optional when `symbol` is provided)'),
  symbol: z
    .string()
    .min(1)
    .optional()
    .describe('Optional identifier name on `line` to auto-snap to its exact 1-based column'),
};

interface HandlerExtra {
  readonly signal?: AbortSignal | undefined;
  readonly _meta?: { readonly progressToken?: string | number | undefined } | undefined;
  readonly sendNotification?:
    | ((notification: {
        method: 'notifications/progress';
        params: {
          progressToken: string | number;
          progress: number;
          message?: string;
        };
      }) => Promise<void>)
    | undefined;
}

export interface McpServerOptions {
  readonly readOnly?: boolean;
  readonly auditLogger?: AuditLogger;
}

export function createKotlinIntelMcpServer(
  pool: WorkspacePool,
  options: McpServerOptions = {},
): McpServer {
  const readOnly = options.readOnly ?? false;
  const auditLogger = options.auditLogger;
  const server = new McpServer({
    name: 'kotlin-intel-mcp',
    version: PACKAGE_VERSION,
  });

  const executeTool = <T extends string>(
    meta: {
      readonly tool: string;
      readonly category: AuditCategory;
      readonly targets?: readonly string[];
      readonly detail?: string;
    },
    fn: () => Promise<T>,
  ) => runAuditedTool(auditLogger, meta, fn);

  server.registerTool(
    'kotlin_diagnostics',
    {
      title: 'Kotlin Diagnostics & Inspections',
      description:
        'Run IntelliJ/K2 compiler diagnostics and Kotlin inspections on one or more files. ' +
        'Automatically resolves the Gradle/Maven/KMP/Android workspace root, syncs disk edits, and returns 1-based positions.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        paths: z
          .array(z.string().min(1))
          .min(1)
          .max(100)
          .describe('Absolute (or cwd-relative) file paths to analyze (max 100)'),
        severity: z
          .enum(['error', 'warning', 'info', 'hint'])
          .optional()
          .describe('Minimum severity to include (default: hint = all)'),
        includeRelated: z
          .boolean()
          .optional()
          .describe('Include related diagnostic locations (default: false)'),
        waitForReadyMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Max ms to wait for initial Gradle/Maven import before returning'),
      },
    },
    async ({ paths, severity, includeRelated, waitForReadyMs }, extra) =>
      executeTool({ tool: 'kotlin_diagnostics', category: 'read', targets: paths }, async () => {
        for (const filePath of paths) {
          pool.assertAllowedPath(filePath);
        }
        const ctx = buildRequestContext(extra);
        const sections: string[] = [];
        const announcedWorkspaces = new Set<string>();
        for (const filePath of paths) {
          const section = await pool.withEngineForPath(filePath, async ({ engine }) => {
            const results = await engine.getDiagnostics(
              [filePath],
              {
                minSeverity: (severity ?? 'hint') as DiagnosticSeverity,
                includeRelated: includeRelated ?? false,
                ...(waitForReadyMs !== undefined ? { waitForReadyMs } : {}),
              },
              ctx,
            );
            const status = engine.status();
            const firstForWorkspace = !announcedWorkspaces.has(status.workspaceRoot);
            announcedWorkspaces.add(status.workspaceRoot);
            return formatDiagnostics(results, firstForWorkspace ? status : undefined);
          });
          sections.push(section);
        }
        return sections.join('\n\n');
      }),
  );

  server.registerTool(
    'kotlin_hover',
    {
      title: 'Kotlin Hover & Inferred Type',
      description:
        'Get inferred K2 type, declaration signature, nullability, and KDoc at a 1-based line and column (or `symbol` name on that line).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: POSITION_SCHEMA,
    },
    async ({ path: filePath, line, column, symbol }, extra) =>
      executeTool({ tool: 'kotlin_hover', category: 'read', targets: [filePath] }, async () => {
        pool.assertAllowedPath(filePath);
        const pos = resolveFilePosition({
          path: filePath,
          line,
          ...(column !== undefined ? { column } : {}),
          ...(symbol !== undefined ? { symbol } : {}),
        });
        const ctx = buildRequestContext(extra);
        return pool.withEngineForPath(pos.path, async ({ engine }) => {
          const hover = await engine.getHover(pos, ctx);
          return formatHover(hover, pos);
        });
      }),
  );

  server.registerTool(
    'kotlin_definition',
    {
      title: 'Kotlin Go to Definition',
      description:
        'Go to symbol definition across project modules, Gradle composite builds, JARs, and KLIBs. Supports `symbol` snapping.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: POSITION_SCHEMA,
    },
    async ({ path: filePath, line, column, symbol }, extra) =>
      executeTool(
        { tool: 'kotlin_definition', category: 'read', targets: [filePath] },
        async () => {
          pool.assertAllowedPath(filePath);
          const pos = resolveFilePosition({
            path: filePath,
            line,
            ...(column !== undefined ? { column } : {}),
            ...(symbol !== undefined ? { symbol } : {}),
          });
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(pos.path, async ({ engine }) => {
            const locations = await engine.getDefinitions(pos, ctx);
            return formatLocations(
              locations,
              `No definition found at ${pos.path}:${pos.line}:${pos.column}.`,
            );
          });
        },
      ),
  );

  server.registerTool(
    'kotlin_type_definition',
    {
      title: 'Kotlin Type Definition',
      description: 'Jump to the type definition of the expression or symbol at a 1-based position.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: POSITION_SCHEMA,
    },
    async ({ path: filePath, line, column, symbol }, extra) =>
      executeTool(
        { tool: 'kotlin_type_definition', category: 'read', targets: [filePath] },
        async () => {
          pool.assertAllowedPath(filePath);
          const pos = resolveFilePosition({
            path: filePath,
            line,
            ...(column !== undefined ? { column } : {}),
            ...(symbol !== undefined ? { symbol } : {}),
          });
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(pos.path, async ({ engine }) => {
            const locations = await engine.getTypeDefinitions(pos, ctx);
            return formatLocations(
              locations,
              `No type definition found at ${pos.path}:${pos.line}:${pos.column}.`,
            );
          });
        },
      ),
  );

  server.registerTool(
    'kotlin_implementations',
    {
      title: 'Kotlin Implementations & Overrides',
      description:
        'Find concrete implementations, subclasses, overrides, or expect/actual counterparts for a symbol.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        ...POSITION_SCHEMA,
        limit: z.number().int().positive().max(500).optional(),
      },
    },
    async ({ path: filePath, line, column, symbol, limit }, extra) =>
      executeTool(
        { tool: 'kotlin_implementations', category: 'read', targets: [filePath] },
        async () => {
          pool.assertAllowedPath(filePath);
          const pos = resolveFilePosition({
            path: filePath,
            line,
            ...(column !== undefined ? { column } : {}),
            ...(symbol !== undefined ? { symbol } : {}),
          });
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(pos.path, async ({ engine }) => {
            const locations = await engine.getImplementations(pos, ctx);
            return formatLocations(
              locations,
              `No implementations found at ${pos.path}:${pos.line}:${pos.column}.`,
              limit ?? 100,
            );
          });
        },
      ),
  );

  server.registerTool(
    'kotlin_references',
    {
      title: 'Kotlin Find References',
      description: 'Find all semantic references/usages of a symbol across the workspace.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        ...POSITION_SCHEMA,
        includeDeclaration: z
          .boolean()
          .optional()
          .describe('Include declaration site (default: false)'),
        limit: z.number().int().positive().max(500).optional(),
      },
    },
    async ({ path: filePath, line, column, symbol, includeDeclaration, limit }, extra) =>
      executeTool(
        { tool: 'kotlin_references', category: 'read', targets: [filePath] },
        async () => {
          pool.assertAllowedPath(filePath);
          const pos = resolveFilePosition({
            path: filePath,
            line,
            ...(column !== undefined ? { column } : {}),
            ...(symbol !== undefined ? { symbol } : {}),
          });
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(pos.path, async ({ engine }) => {
            const locations = await engine.getReferences(pos, includeDeclaration ?? false, ctx);
            return formatLocations(
              locations,
              `No references found at ${pos.path}:${pos.line}:${pos.column}.`,
              limit ?? 100,
            );
          });
        },
      ),
  );

  server.registerTool(
    'kotlin_symbols',
    {
      title: 'Kotlin Document & Workspace Symbols',
      description:
        'List hierarchical symbols in a file (when `path` is a file and `query` is omitted) ' +
        'or fuzzy-search symbols across the workspace (when `query` is provided).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        path: z.string().min(1).describe('Path to a file or any directory inside the workspace'),
        query: z.string().optional().describe('Workspace symbol search query'),
        limit: z.number().int().positive().max(200).optional(),
      },
    },
    async ({ path: targetPath, query, limit }, extra) =>
      executeTool({ tool: 'kotlin_symbols', category: 'read', targets: [targetPath] }, async () => {
        const ctx = buildRequestContext(extra);
        return pool.withEngineForPath(targetPath, async ({ engine }) => {
          if (query !== undefined && query.trim().length > 0) {
            const symbols = await engine.searchWorkspaceSymbols(query.trim(), limit ?? 50, ctx);
            return formatWorkspaceSymbols(query.trim(), symbols);
          }
          if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
            throw new Error('Provide `query` when `path` is a directory, or pass a file path.');
          }
          const symbols = await engine.getDocumentSymbols(targetPath, ctx);
          return formatDocumentSymbols(targetPath, symbols);
        });
      }),
  );

  server.registerTool(
    'kotlin_code_actions',
    {
      title: 'Kotlin List Code Actions & Quick Fixes',
      description:
        'List available IntelliJ quick fixes, intentions, and source actions (read-only) for a 1-based line range. ' +
        'Use `kotlin_apply_code_action` to apply an action to disk.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        path: z.string().min(1).describe('Path to the source file'),
        line: z.number().int().min(1).describe('1-based start line'),
        endLine: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('1-based inclusive end line (defaults to `line`)'),
      },
    },
    async ({ path: filePath, line, endLine }, extra) =>
      executeTool(
        { tool: 'kotlin_code_actions', category: 'read', targets: [filePath] },
        async () => {
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(filePath, async ({ engine }) => {
            const actions = await engine.getCodeActions(
              filePath,
              { startLine: line, endLine: endLine ?? line },
              ctx,
            );
            return formatCodeActions(filePath, line, actions);
          });
        },
      ),
  );

  server.registerTool(
    'kotlin_apply_code_action',
    {
      title: 'Kotlin Apply Code Action / Quick Fix',
      description:
        'Apply a named IntelliJ quick fix or source action (e.g., "Replace with dot call", "Organize imports") ' +
        'directly to files inside the workspace.',
      annotations: WRITE_ANNOTATIONS,
      inputSchema: {
        path: z.string().min(1).describe('Path to the source file'),
        line: z.number().int().min(1).describe('1-based start line'),
        endLine: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('1-based inclusive end line (defaults to `line`)'),
        title: z.string().min(1).describe('Exact action title returned by `kotlin_code_actions`'),
      },
    },
    async ({ path: filePath, line, endLine, title }, extra) =>
      executeTool(
        { tool: 'kotlin_apply_code_action', category: 'write', targets: [filePath], detail: title },
        async () => {
          if (readOnly) {
            throw new PolicyDeniedError(
              'Write operations are disabled in read-only mode (--read-only / KOTLIN_INTEL_READ_ONLY).',
            );
          }
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(filePath, async ({ engine }) => {
            const result = await engine.applyCodeAction(
              filePath,
              { startLine: line, endLine: endLine ?? line },
              title,
              ctx,
            );
            return formatAppliedCodeAction(result);
          });
        },
      ),
  );

  server.registerTool(
    'kotlin_rename',
    {
      title: 'Kotlin Semantic Rename Refactoring',
      description:
        'Semantically rename a symbol across all references in the workspace. ' +
        'Defaults to `dryRun: true` (preview affected files and edit counts); pass `dryRun: false` to apply atomically to disk.',
      annotations: WRITE_ANNOTATIONS,
      inputSchema: {
        ...POSITION_SCHEMA,
        newName: z.string().min(1).describe('New identifier name'),
        dryRun: z
          .boolean()
          .optional()
          .describe('Preview edits without modifying files (default: true)'),
      },
    },
    async ({ path: filePath, line, column, symbol, newName, dryRun }, extra) => {
      const effectiveDryRun = dryRun ?? true;
      return executeTool(
        {
          tool: 'kotlin_rename',
          category: effectiveDryRun ? 'read' : 'write',
          targets: [filePath],
          detail: `dryRun=${effectiveDryRun}`,
        },
        async () => {
          if (readOnly && !effectiveDryRun) {
            throw new PolicyDeniedError(
              'Write operations are disabled in read-only mode (--read-only / KOTLIN_INTEL_READ_ONLY). Pass dryRun=true to preview.',
            );
          }
          pool.assertAllowedPath(filePath);
          const pos = resolveFilePosition({
            path: filePath,
            line,
            ...(column !== undefined ? { column } : {}),
            ...(symbol !== undefined ? { symbol } : {}),
          });
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(pos.path, async ({ engine }) => {
            const result = await engine.renameSymbol(
              pos,
              newName,
              { dryRun: effectiveDryRun },
              ctx,
            );
            return formatRenameResult(result);
          });
        },
      );
    },
  );

  server.registerTool(
    'kotlin_decompile',
    {
      title: 'Kotlin Decompile Library Class',
      description:
        'Decompile a library dependency URI (e.g., `jar://...` or `jrt://...` returned by `kotlin_definition` or `kotlin_symbols`) ' +
        'into readable Kotlin/Java source via IntelliJ decompiler.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        workspacePath: z
          .string()
          .min(1)
          .describe('Any file or directory inside the workspace that depends on the library'),
        uri: z
          .string()
          .min(1)
          .describe('Library URI returned by `kotlin_definition` (e.g., `jar:///...!/Foo.class`)'),
        maxLines: z
          .number()
          .int()
          .positive()
          .max(2000)
          .optional()
          .describe('Max lines to return (default: 400)'),
      },
    },
    async ({ workspacePath, uri, maxLines }, extra) =>
      executeTool(
        { tool: 'kotlin_decompile', category: 'read', targets: [workspacePath], detail: uri },
        async () => {
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(workspacePath, async ({ engine }) => {
            const doc = await engine.decompile(uri, ctx);
            return formatDecompiledDocument(doc, uri, maxLines ?? 400);
          });
        },
      ),
  );

  server.registerTool(
    'kotlin_call_hierarchy',
    {
      title: 'Kotlin Call Hierarchy',
      description:
        'Inspect incoming callers or outgoing callees of a function/method at a 1-based position (supports `symbol` snapping).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        ...POSITION_SCHEMA,
        direction: z.enum(['incoming', 'outgoing']).describe('Call hierarchy direction'),
      },
    },
    async ({ path: filePath, line, column, symbol, direction }, extra) =>
      executeTool(
        {
          tool: 'kotlin_call_hierarchy',
          category: 'read',
          targets: [filePath],
          detail: direction,
        },
        async () => {
          pool.assertAllowedPath(filePath);
          const pos = resolveFilePosition({
            path: filePath,
            line,
            ...(column !== undefined ? { column } : {}),
            ...(symbol !== undefined ? { symbol } : {}),
          });
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(pos.path, async ({ engine }) => {
            const items = await engine.getCallHierarchy(pos, direction, ctx);
            return formatCallHierarchy(items, direction);
          });
        },
      ),
  );

  server.registerTool(
    'kotlin_workspace_status',
    {
      title: 'Kotlin Workspace Status & Lifecycle',
      description:
        'Show status and recent Gradle/Maven import logs of active Kotlin workspaces, or trigger `reload` / `clear_cache` for a specific workspace path.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        path: z.string().optional().describe('Optional path inside a target workspace'),
        action: z
          .enum(['status', 'reload', 'clear_cache'])
          .optional()
          .describe('Action to run (default: status)'),
      },
    },
    async ({ path: targetPath, action }, extra) => {
      const verb = action ?? 'status';
      return executeTool(
        {
          tool: 'kotlin_workspace_status',
          category: verb === 'clear_cache' ? 'write' : 'lifecycle',
          ...(targetPath ? { targets: [targetPath] } : {}),
          detail: `action=${verb}`,
        },
        async () => {
          if (verb === 'clear_cache' && readOnly) {
            throw new PolicyDeniedError(
              'Cache deletion is disabled in read-only mode (--read-only / KOTLIN_INTEL_READ_ONLY).',
            );
          }
          if (verb === 'status' && !targetPath) {
            return formatWorkspaceStatuses(pool.listStatuses());
          }
          if (!targetPath) {
            throw new Error(`'path' is required for action '${verb}'.`);
          }
          const ctx = buildRequestContext(extra);
          return pool.withEngineForPath(targetPath, async ({ engine }) => {
            if (verb === 'reload') {
              const updated = await engine.reloadWorkspace(ctx);
              return formatWorkspaceStatuses([updated]);
            }
            if (verb === 'clear_cache') {
              const updated = await engine.clearCacheAndRestart(ctx);
              return formatWorkspaceStatuses([updated]);
            }
            return formatWorkspaceStatuses([engine.status()]);
          });
        },
      );
    },
  );

  return server;
}

export async function startMcpStdioServer(
  configOverrides: Partial<BrokerConfig> = {},
): Promise<void> {
  const config = loadBrokerConfig(configOverrides);
  const pool = new WorkspacePool(config);
  const auditLogger = config.auditLogPath ? new AuditLogger(config.auditLogPath) : undefined;
  const server = createKotlinIntelMcpServer(pool, {
    readOnly: config.readOnly,
    ...(auditLogger ? { auditLogger } : {}),
  });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = (exitCode?: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void pool.shutdownAll().finally(() => {
      if (exitCode !== undefined) {
        process.exit(exitCode);
      }
    });
  };

  transport.onclose = () => shutdown(0);
  process.stdin.once('end', () => shutdown(0));
  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));

  await server.connect(transport);
}

function buildRequestContext(extra?: HandlerExtra): RequestContext {
  const progressToken = extra?._meta?.progressToken;
  const sendNotification = extra?.sendNotification;
  let progressCounter = 0;

  const onProgress =
    progressToken !== undefined && sendNotification
      ? (message: string): void => {
          progressCounter += 1;
          void sendNotification({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress: progressCounter,
              message,
            },
          }).catch(() => {
            // Ignore progress notification transport failures.
          });
        }
      : undefined;

  return {
    ...(extra?.signal ? { signal: extra.signal } : {}),
    ...(onProgress ? { onProgress } : {}),
  };
}

async function runAuditedTool(
  auditLogger: AuditLogger | undefined,
  meta: {
    readonly tool: string;
    readonly category: AuditCategory;
    readonly targets?: readonly string[];
    readonly detail?: string;
  },
  fn: () => Promise<string>,
): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}> {
  const start = Date.now();
  try {
    const text = await fn();
    auditLogger?.record({
      tool: meta.tool,
      category: meta.category,
      outcome: 'allowed',
      durationMs: Date.now() - start,
      ...(meta.targets ? { targets: meta.targets } : {}),
      ...(meta.detail ? { detail: meta.detail } : {}),
    });
    return { content: [{ type: 'text', text }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const outcome = error instanceof PolicyDeniedError ? 'denied' : 'error';
    auditLogger?.record({
      tool: meta.tool,
      category: meta.category,
      outcome,
      durationMs: Date.now() - start,
      ...(meta.targets ? { targets: meta.targets } : {}),
      detail: meta.detail ? `${meta.detail} (${message})` : message,
    });
    return {
      content: [{ type: 'text', text: `Error: ${message}` }],
      isError: true,
    };
  }
}
