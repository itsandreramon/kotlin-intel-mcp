#!/usr/bin/env node
import * as fs from 'node:fs';
import { loadBrokerConfig, parseAllowedRootsList } from '../broker/config.js';
import { WorkspacePool } from '../broker/pool.js';
import {
  checkKotlinLspUpdate,
  ensureKotlinLspInstalled,
} from '../engine/kotlin-lsp/installer.js';
import type { DiagnosticSeverity } from '../engine/types.js';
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
} from '../mcp/formatters.js';
import { startMcpStdioServer } from '../mcp/server.js';
import { PACKAGE_VERSION } from '../version.js';
import { resolveFilePosition } from '../workspace/position.js';
import {
  hasAnyFlag,
  positionalArgs,
  readAllFlags,
  readAnyFlag,
  resolveCliCommand,
  type CanonicalCliCommand,
} from './args.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const rawCommand = args[0];
  const command = resolveCliCommand(rawCommand);

  if (!command) {
    throw new Error(`Unknown command: ${rawCommand}. Run 'kti --help'.`);
  }

  if (command === 'serve') {
    const serveArgs = args.slice(1);
    const readOnlyFlag = hasAnyFlag(serveArgs, ['--read-only']);
    const auditLogPath = readAnyFlag(serveArgs, ['--audit-log']);
    const allowedRoots = parseAllowedRootsList(readAllFlags(serveArgs, ['--allowed-roots']));
    await startMcpStdioServer({
      ...(readOnlyFlag ? { readOnly: true } : {}),
      ...(auditLogPath ? { auditLogPath } : {}),
      ...(allowedRoots ? { allowedRoots } : {}),
    });
    return;
  }

  if (command === 'help') {
    printHelp();
    return;
  }

  if (command === 'version') {
    console.log(PACKAGE_VERSION);
    return;
  }

  const cliAllowedRoots = parseAllowedRootsList(readAllFlags(args.slice(1), ['--allowed-roots']));
  const config = loadBrokerConfig({
    ...(cliAllowedRoots ? { allowedRoots: cliAllowedRoots } : {}),
  });

  if (command === 'setup') {
    if (args.includes('--check')) {
      const info = await checkKotlinLspUpdate({
        ...(config.lspPath ? { configuredPath: config.lspPath } : {}),
        cacheDir: config.cacheDir,
      });
      console.log(
        JSON.stringify(
          {
            installedSource: info.installed?.source ?? null,
            launcherPath: info.installed?.launcherPath ?? null,
            routerPath: info.installed?.routerPath ?? null,
            pinnedVersion: info.pinnedVersion,
            latestUpstreamVersion: info.latestVersion,
            updateAvailable: info.updateAvailable,
          },
          null,
          2,
        ),
      );
      return;
    }

    const forceUpdate = args.includes('--update');
    const resolved = await ensureKotlinLspInstalled({
      ...(config.lspPath ? { configuredPath: config.lspPath } : {}),
      ...(config.lspVersion ? { pinnedVersion: config.lspVersion } : {}),
      ...(config.lspSha256 ? { pinnedSha256: config.lspSha256 } : {}),
      cacheDir: config.cacheDir,
      autoDownload: true,
      forceUpdate,
      onProgress: (p) => console.error(`[${p.stage}] ${p.message}`),
    });
    console.log(
      JSON.stringify(
        {
          source: resolved.source,
          launcherPath: resolved.launcherPath,
          routerPath: resolved.routerPath ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }

  const jsonMode = hasAnyFlag(args, ['--json', '-j']);
  const readOnly = config.readOnly || hasAnyFlag(args, ['--read-only']);
  // One-shot CLI commands exit immediately after one query; skip persistent OS file watchers.
  const pool = new WorkspacePool(
    { ...config, watchFiles: false },
    { enableIdleReaper: false },
  );

  try {
    await dispatchCliCommand(command, args.slice(1), pool, jsonMode, readOnly);
  } finally {
    await pool.shutdownAll();
  }
}

async function dispatchCliCommand(
  command: CanonicalCliCommand,
  rest: string[],
  pool: WorkspacePool,
  jsonMode: boolean,
  readOnly: boolean,
): Promise<void> {
  switch (command) {
    case 'diagnostics': {
      const severity = (readAnyFlag(rest, ['--severity']) ?? 'hint') as DiagnosticSeverity;
      const includeRelated = rest.includes('--related');
      const files = positionalArgs(rest, ['--severity', '--allowed-roots']);
      if (files.length === 0) throw new Error('Usage: kti diag <file...> [--severity <lvl>]');
      for (const f of files) pool.assertAllowedPath(f);
      await pool.withEngineForPath(files[0]!, async ({ engine }) => {
        const results = await engine.getDiagnostics(files, {
          minSeverity: severity,
          includeRelated,
        });
        output(jsonMode, results, () => formatDiagnostics(results, engine.status()));
      });
      return;
    }

    case 'hover': {
      const pos = parsePositionArgs(rest, 'hover', pool);
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getHover(pos);
        output(jsonMode, result, () => formatHover(result, pos));
      });
      return;
    }

    case 'definition': {
      const pos = parsePositionArgs(rest, 'def', pool);
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getDefinitions(pos);
        output(jsonMode, result, () =>
          formatLocations(result, `No definition found at ${pos.path}:${pos.line}:${pos.column}.`),
        );
      });
      return;
    }

    case 'type-definition': {
      const pos = parsePositionArgs(rest, 'tdef', pool);
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getTypeDefinitions(pos);
        output(jsonMode, result, () =>
          formatLocations(
            result,
            `No type definition found at ${pos.path}:${pos.line}:${pos.column}.`,
          ),
        );
      });
      return;
    }

    case 'implementations': {
      const pos = parsePositionArgs(rest, 'impl', pool);
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getImplementations(pos);
        output(jsonMode, result, () =>
          formatLocations(
            result,
            `No implementations found at ${pos.path}:${pos.line}:${pos.column}.`,
          ),
        );
      });
      return;
    }

    case 'references': {
      const includeDecl = rest.includes('--include-declaration');
      const pos = parsePositionArgs(rest, 'refs', pool);
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getReferences(pos, includeDecl);
        output(jsonMode, result, () =>
          formatLocations(result, `No references found at ${pos.path}:${pos.line}:${pos.column}.`),
        );
      });
      return;
    }

    case 'symbols': {
      const pos = positionalArgs(rest, ['--limit', '-l', '--allowed-roots']);
      const limit = Number.parseInt(readAnyFlag(rest, ['--limit', '-l']) ?? '50', 10);
      const target = pos[0];
      const query = pos[1];
      if (!target) throw new Error('Usage: kti sym <file-or-dir> [query]');
      await pool.withEngineForPath(target, async ({ engine }) => {
        if (query) {
          const result = await engine.searchWorkspaceSymbols(query, limit);
          output(jsonMode, result, () => formatWorkspaceSymbols(query, result));
        } else {
          if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
            throw new Error('Provide a search query when passing a directory.');
          }
          const result = await engine.getDocumentSymbols(target);
          output(jsonMode, result, () => formatDocumentSymbols(target, result));
        }
      });
      return;
    }

    case 'actions': {
      const applyTitle = readAnyFlag(rest, ['--apply', '-a']);
      const pos = positionalArgs(rest, ['--apply', '-a', '--allowed-roots']);
      const filePath = pos[0];
      const rangeToken = pos[1];
      if (!filePath || !rangeToken) {
        throw new Error('Usage: kti act <file> <line[-endLine]> [-a|--apply <title>]');
      }
      const [startStr, endStr] = rangeToken.split('-');
      const startLine = Number.parseInt(startStr ?? '', 10);
      const endLine = endStr ? Number.parseInt(endStr, 10) : startLine;
      if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
        throw new Error(`Invalid line range: ${rangeToken}`);
      }
      await pool.withEngineForPath(filePath, async ({ engine }) => {
        if (applyTitle) {
          if (readOnly) {
            throw new Error(
              'Write operations are disabled in read-only mode (--read-only / KOTLIN_INTEL_READ_ONLY).',
            );
          }
          const result = await engine.applyCodeAction(filePath, { startLine, endLine }, applyTitle);
          output(jsonMode, result, () => formatAppliedCodeAction(result));
        } else {
          const result = await engine.getCodeActions(filePath, { startLine, endLine });
          output(jsonMode, result, () => formatCodeActions(filePath, startLine, result));
        }
      });
      return;
    }

    case 'rename': {
      const apply = hasAnyFlag(rest, ['--apply', '-a']);
      const symbol = readAnyFlag(rest, ['--symbol', '-s']);
      const posArgs = positionalArgs(rest, ['--symbol', '-s', '--allowed-roots']);
      const filePath = posArgs[0];
      const coord = posArgs[1];
      const newName = posArgs[2];
      if (!filePath || !coord || !newName) {
        throw new Error(
          'Usage: kti ren <file> <line[:col]> <newName> [-s|--symbol <name>] [-a|--apply]',
        );
      }
      pool.assertAllowedPath(filePath);
      const pos = resolveCoord(filePath, coord, symbol);
      if (apply && readOnly) {
        throw new Error(
          'Write operations are disabled in read-only mode (--read-only / KOTLIN_INTEL_READ_ONLY).',
        );
      }
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.renameSymbol(pos, newName, { dryRun: !apply });
        output(jsonMode, result, () => formatRenameResult(result));
      });
      return;
    }

    case 'decompile': {
      const maxLines = Number.parseInt(readAnyFlag(rest, ['--max-lines']) ?? '400', 10);
      const pos = positionalArgs(rest, ['--max-lines', '--allowed-roots']);
      const workspacePath = pos[0];
      const uri = pos[1];
      if (!workspacePath || !uri) {
        throw new Error('Usage: kti dec <workspace-path> <jar-or-jrt-uri>');
      }
      await pool.withEngineForPath(workspacePath, async ({ engine }) => {
        const doc = await engine.decompile(uri);
        output(jsonMode, doc, () => formatDecompiledDocument(doc, uri, maxLines));
      });
      return;
    }

    case 'calls': {
      const direction = (readAnyFlag(rest, ['--direction', '-d']) ?? 'incoming') as
        | 'incoming'
        | 'outgoing';
      const pos = parsePositionArgs(rest, 'calls', pool, ['--direction', '-d']);
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getCallHierarchy(pos, direction);
        output(jsonMode, result, () => formatCallHierarchy(result, direction));
      });
      return;
    }

    case 'status': {
      const pos = positionalArgs(rest, ['--allowed-roots']);
      const target = pos[0] ?? process.cwd();
      await pool.withEngineForPath(target, async ({ engine }) => {
        const st = await engine.waitUntilReady();
        output(jsonMode, st, () => formatWorkspaceStatuses([st]));
      });
      return;
    }

    case 'reload': {
      const pos = positionalArgs(rest, ['--allowed-roots']);
      const target = pos[0] ?? process.cwd();
      await pool.withEngineForPath(target, async ({ engine }) => {
        const st = await engine.reloadWorkspace();
        output(jsonMode, st, () => formatWorkspaceStatuses([st]));
      });
      return;
    }

    default:
      throw new Error(`Unsupported CLI command: ${command}`);
  }
}

function parsePositionArgs(
  args: readonly string[],
  cmdName: string,
  pool: WorkspacePool,
  extraFlagsWithValue: readonly string[] = [],
): { path: string; line: number; column: number } {
  const symbol = readAnyFlag(args, ['--symbol', '-s']);
  const pos = positionalArgs(args, ['--symbol', '-s', '--allowed-roots', ...extraFlagsWithValue]);
  const filePath = pos[0];
  const coord = pos[1];
  if (!filePath || !coord) {
    throw new Error(`Usage: kti ${cmdName} <file> <line[:col]> [-s|--symbol <name>]`);
  }
  pool.assertAllowedPath(filePath);
  return resolveCoord(filePath, coord, symbol);
}

function resolveCoord(
  filePath: string,
  coord: string,
  symbol: string | undefined,
): { path: string; line: number; column: number } {
  const [lineStr, colStr] = coord.split(':');
  const line = Number.parseInt(lineStr ?? '', 10);
  const column = colStr !== undefined ? Number.parseInt(colStr, 10) : undefined;
  return resolveFilePosition({
    path: filePath,
    line,
    ...(column !== undefined ? { column } : {}),
    ...(symbol !== undefined ? { symbol } : {}),
  });
}

function output(jsonMode: boolean, value: unknown, formatText: () => string): void {
  if (jsonMode) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    console.log(formatText());
  }
}

function printHelp(): void {
  console.log(`kti (kotlin-intel-mcp) v${PACKAGE_VERSION} — Invisible multi-repo IntelliJ/K2 Kotlin intelligence

Usage:
  kti [serve] [--read-only] [--audit-log <path>] [--allowed-roots <dirs>]
                                                          Start MCP server over stdio
  kti setup [--check | --update]                          Check, verify, or update kotlin-lsp
  kti diag|diagnostics <file...> [--severity <lvl>]       Run IntelliJ diagnostics & inspections
  kti hov|hover <file> <line[:col]> [-s <name>]           Get inferred type & KDoc
  kti def|definition <file> <line[:col]> [-s <name>]      Go to definition
  kti tdef|type-definition <file> <line[:col]>            Go to type definition
  kti impl|implementations <file> <line[:col]>            Find implementations / overrides
  kti refs|references <file> <line[:col]>                 Find semantic usages
  kti sym|symbols <file-or-dir> [query] [-l <limit>]      File outline or workspace symbol search
  kti act|actions <file> <line[-end]> [-a <title>]        List or apply IntelliJ quick fixes
  kti ren|rename <file> <line[:col]> <new> [-s <n>] [-a]  Semantic rename (dry-run by default)
  kti dec|decompile <workspace> <jar-or-jrt-uri>          Decompile library class via IntelliJ
  kti calls <file> <line[:col]> [-d incoming|outgoing]    Inspect call hierarchy
  kti st|status [path]                                    Show workspace import/index status
  kti reload [path]                                       Trigger Gradle/Maven workspace reload

Flags:
  -s, --symbol <name>                                     Auto-snap to exact column of symbol on line
  -a, --apply [title]                                     Apply rename (flag) or code action (with title)
  -d, --direction <dir>                                   Call hierarchy direction (incoming | outgoing)
  -l, --limit <n>                                         Max symbols to return
  -j, --json                                              Output raw structured JSON
  --read-only                                             Disable write & cache-clear operations
  --audit-log <path>                                      Append structured JSONL audit events
  --allowed-roots <dirs>                                  Restrict access to colon/semicolon-separated root dirs (repeatable)
  -v, --version                                           Print version
  -h, --help                                              Show this help
`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
