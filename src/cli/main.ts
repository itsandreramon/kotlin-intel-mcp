#!/usr/bin/env node
import * as fs from 'node:fs';
import { loadBrokerConfig } from '../broker/config.js';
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === 'serve') {
    await startMcpStdioServer();
    return;
  }

  if (command === '-h' || command === '--help' || command === 'help') {
    printHelp();
    return;
  }

  if (command === '-v' || command === '--version') {
    console.log(PACKAGE_VERSION);
    return;
  }

  const config = loadBrokerConfig();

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

  const jsonMode = args.includes('--json');
  const pool = new WorkspacePool(config, { enableIdleReaper: false });

  try {
    await dispatchCliCommand(command, args.slice(1), pool, jsonMode);
  } finally {
    await pool.shutdownAll();
  }
}

async function dispatchCliCommand(
  command: string,
  rest: string[],
  pool: WorkspacePool,
  jsonMode: boolean,
): Promise<void> {
  switch (command) {
    case 'diagnostics':
    case 'diag': {
      const severity = (readFlag(rest, '--severity') ?? 'hint') as DiagnosticSeverity;
      const includeRelated = rest.includes('--related');
      const files = positionalArgs(rest, ['--severity']);
      if (files.length === 0) throw new Error('Usage: kotlin-intel-mcp diagnostics <file...>');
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
      const pos = parsePositionArgs(rest, 'hover');
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getHover(pos);
        output(jsonMode, result, () => formatHover(result, pos));
      });
      return;
    }

    case 'definition':
    case 'def': {
      const pos = parsePositionArgs(rest, 'definition');
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getDefinitions(pos);
        output(jsonMode, result, () =>
          formatLocations(result, `No definition found at ${pos.path}:${pos.line}:${pos.column}.`),
        );
      });
      return;
    }

    case 'type-definition': {
      const pos = parsePositionArgs(rest, 'type-definition');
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

    case 'implementations':
    case 'impl': {
      const pos = parsePositionArgs(rest, 'implementations');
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

    case 'references':
    case 'refs': {
      const includeDecl = rest.includes('--include-declaration');
      const pos = parsePositionArgs(rest, 'references');
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getReferences(pos, includeDecl);
        output(jsonMode, result, () =>
          formatLocations(result, `No references found at ${pos.path}:${pos.line}:${pos.column}.`),
        );
      });
      return;
    }

    case 'symbols': {
      const pos = positionalArgs(rest, ['--limit']);
      const limit = Number.parseInt(readFlag(rest, '--limit') ?? '50', 10);
      const target = pos[0];
      const query = pos[1];
      if (!target) throw new Error('Usage: kotlin-intel-mcp symbols <file-or-dir> [query]');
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
      const applyTitle = readFlag(rest, '--apply');
      const pos = positionalArgs(rest, ['--apply']);
      const filePath = pos[0];
      const rangeToken = pos[1];
      if (!filePath || !rangeToken) {
        throw new Error('Usage: kotlin-intel-mcp actions <file> <line[-endLine]> [--apply <title>]');
      }
      const [startStr, endStr] = rangeToken.split('-');
      const startLine = Number.parseInt(startStr ?? '', 10);
      const endLine = endStr ? Number.parseInt(endStr, 10) : startLine;
      if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
        throw new Error(`Invalid line range: ${rangeToken}`);
      }
      await pool.withEngineForPath(filePath, async ({ engine }) => {
        if (applyTitle) {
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
      const apply = rest.includes('--apply');
      const symbol = readFlag(rest, '--symbol');
      const posArgs = positionalArgs(rest, ['--symbol']);
      const filePath = posArgs[0];
      const coord = posArgs[1];
      const newName = posArgs[2];
      if (!filePath || !coord || !newName) {
        throw new Error(
          'Usage: kotlin-intel-mcp rename <file> <line[:col]> <newName> [--symbol <name>] [--apply]',
        );
      }
      const pos = resolveCoord(filePath, coord, symbol);
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.renameSymbol(pos, newName, { dryRun: !apply });
        output(jsonMode, result, () => formatRenameResult(result));
      });
      return;
    }

    case 'decompile': {
      const maxLines = Number.parseInt(readFlag(rest, '--max-lines') ?? '400', 10);
      const pos = positionalArgs(rest, ['--max-lines']);
      const workspacePath = pos[0];
      const uri = pos[1];
      if (!workspacePath || !uri) {
        throw new Error('Usage: kotlin-intel-mcp decompile <workspace-path> <jar-or-jrt-uri>');
      }
      await pool.withEngineForPath(workspacePath, async ({ engine }) => {
        const doc = await engine.decompile(uri);
        output(jsonMode, doc, () => formatDecompiledDocument(doc, uri, maxLines));
      });
      return;
    }

    case 'calls': {
      const direction = (readFlag(rest, '--direction') ?? 'incoming') as 'incoming' | 'outgoing';
      const pos = parsePositionArgs(rest, 'calls', ['--direction']);
      await pool.withEngineForPath(pos.path, async ({ engine }) => {
        const result = await engine.getCallHierarchy(pos, direction);
        output(jsonMode, result, () => formatCallHierarchy(result, direction));
      });
      return;
    }

    case 'status': {
      const pos = positionalArgs(rest, []);
      const target = pos[0] ?? process.cwd();
      await pool.withEngineForPath(target, async ({ engine }) => {
        const st = await engine.waitUntilReady();
        output(jsonMode, st, () => formatWorkspaceStatuses([st]));
      });
      return;
    }

    case 'reload': {
      const pos = positionalArgs(rest, []);
      const target = pos[0] ?? process.cwd();
      await pool.withEngineForPath(target, async ({ engine }) => {
        const st = await engine.reloadWorkspace();
        output(jsonMode, st, () => formatWorkspaceStatuses([st]));
      });
      return;
    }

    default:
      throw new Error(`Unknown command: ${command}. Run 'kotlin-intel-mcp --help'.`);
  }
}

function parsePositionArgs(
  args: readonly string[],
  cmdName: string,
  extraFlagsWithValue: readonly string[] = [],
): { path: string; line: number; column: number } {
  const symbol = readFlag(args, '--symbol');
  const pos = positionalArgs(args, ['--symbol', ...extraFlagsWithValue]);
  const filePath = pos[0];
  const coord = pos[1];
  if (!filePath || !coord) {
    throw new Error(
      `Usage: kotlin-intel-mcp ${cmdName} <file> <line[:col]> [--symbol <name>]`,
    );
  }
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

function readFlag(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

function positionalArgs(args: readonly string[], flagsWithValue: readonly string[]): string[] {
  const valueFlags = new Set(flagsWithValue);
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (valueFlags.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith('--')) continue;
    result.push(token);
  }
  return result;
}

function output(jsonMode: boolean, value: unknown, formatText: () => string): void {
  if (jsonMode) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    console.log(formatText());
  }
}

function printHelp(): void {
  console.log(`kotlin-intel-mcp v${PACKAGE_VERSION} — Invisible multi-repo IntelliJ/K2 Kotlin intelligence

Usage:
  kotlin-intel-mcp [serve]                                      Start MCP server over stdio
  kotlin-intel-mcp setup [--check | --update]                   Check, verify, or update kotlin-lsp
  kotlin-intel-mcp diagnostics <file...> [--severity <lvl>]     Run IntelliJ diagnostics & inspections
  kotlin-intel-mcp hover <file> <line[:col]> [--symbol <name>]  Get inferred type & KDoc
  kotlin-intel-mcp definition <file> <line[:col]> [--symbol]    Go to definition
  kotlin-intel-mcp type-definition <file> <line[:col]>          Go to type definition
  kotlin-intel-mcp implementations <file> <line[:col]>          Find implementations / overrides
  kotlin-intel-mcp references <file> <line[:col]>               Find semantic usages
  kotlin-intel-mcp symbols <file-or-dir> [query]                File outline or workspace symbol search
  kotlin-intel-mcp actions <file> <line[-end]> [--apply <t>]    List or apply IntelliJ quick fixes
  kotlin-intel-mcp rename <file> <line[:col]> <new> [--apply]   Semantic rename (dry-run by default)
  kotlin-intel-mcp decompile <workspace> <jar-or-jrt-uri>       Decompile library class via IntelliJ
  kotlin-intel-mcp calls <file> <line[:col]> [--direction]      Inspect call hierarchy
  kotlin-intel-mcp status [path]                                Show workspace import/index status
  kotlin-intel-mcp reload [path]                                Trigger Gradle/Maven workspace reload

Flags:
  --symbol <name>                                               Auto-snap to exact column of symbol on line
  --json                                                        Output raw structured JSON
`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
