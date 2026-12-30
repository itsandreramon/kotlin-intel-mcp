import type {
  AppliedCodeActionResult,
  CallHierarchyItem,
  CodeActionItem,
  DecompiledDocument,
  DiagnosticResult,
  DocumentSymbolItem,
  HoverResult,
  RenameResult,
  SymbolLocation,
  WorkspaceStatus,
  WorkspaceSymbolItem,
} from '../engine/types.js';

export function formatDiagnostics(
  results: readonly DiagnosticResult[],
  status?: WorkspaceStatus,
): string {
  const lines: string[] = [];

  if (status && status.phase === 'importing') {
    lines.push(
      `[workspace still importing: ${status.workspaceRoot} — results may be incomplete]`,
    );
  }

  if (status?.importWarnings && status.importWarnings.length > 0) {
    lines.push(
      `[workspace import had partial failures in ${status.workspaceRoot} — diagnostics for affected modules may be incomplete:]`,
    );
    for (const warning of status.importWarnings) {
      lines.push(`- ${warning}`);
    }
  }

  let total = 0;
  for (const fileResult of results) {
    if (fileResult.diagnostics.length === 0) continue;
    lines.push(`## ${fileResult.path} (${fileResult.diagnostics.length})`);
    for (const item of fileResult.diagnostics) {
      total += 1;
      const tag = item.severity.toUpperCase();
      const metaParts = [item.source, item.code].filter((p): p is string => Boolean(p));
      const meta = metaParts.length > 0 ? ` [${metaParts.join(':')}]` : '';
      lines.push(`- ${tag} ${item.path}:${item.line}:${item.column}${meta} ${item.message}`);
      if (item.related && item.related.length > 0) {
        for (const rel of item.related) {
          lines.push(`  - related ${rel.path}:${rel.line}:${rel.column}: ${rel.message}`);
        }
      }
    }
  }

  if (total === 0) {
    const fileList = results.map((r) => r.path).join(', ');
    lines.push(`No diagnostics found in ${fileList || 'requested files'}.`);
  }

  return lines.join('\n');
}

export function formatHover(
  hover: HoverResult | null,
  location: { readonly path: string; readonly line: number; readonly column: number },
): string {
  if (!hover) {
    return `No hover info at ${location.path}:${location.line}:${location.column}.`;
  }
  return hover.contents;
}

export function formatLocations(
  locations: readonly SymbolLocation[],
  emptyMessage: string,
  limit = 100,
): string {
  if (locations.length === 0) return emptyMessage;

  const shown = locations.slice(0, Math.max(1, limit));
  const lines = shown.map((loc) => {
    const preview = loc.preview ? `  ${loc.preview}` : '';
    return `- ${loc.path}:${loc.line}:${loc.column}${preview}`;
  });

  if (locations.length > shown.length) {
    lines.push(`... (${locations.length - shown.length} more results omitted)`);
  }

  return lines.join('\n');
}

export function formatDocumentSymbols(
  filePath: string,
  symbols: readonly DocumentSymbolItem[],
): string {
  if (symbols.length === 0) return `No symbols found in ${filePath}.`;
  const lines: string[] = [`## ${filePath}`];

  const visit = (items: readonly DocumentSymbolItem[], depth: number): void => {
    const indent = '  '.repeat(depth);
    for (const item of items) {
      const rawDetail = item.detail?.trim() ?? '';
      const detail = rawDetail
        ? rawDetail.startsWith(':') || rawDetail.startsWith('(')
          ? rawDetail
          : `: ${rawDetail}`
        : '';
      lines.push(`${indent}- ${item.kind} ${item.name}${detail} (L${item.line}-L${item.endLine})`);
      if (item.children && item.children.length > 0) {
        visit(item.children, depth + 1);
      }
    }
  };

  visit(symbols, 0);
  return lines.join('\n');
}

export function formatWorkspaceSymbols(
  query: string,
  symbols: readonly WorkspaceSymbolItem[],
): string {
  if (symbols.length === 0) return `No workspace symbols matching "${query}".`;
  return symbols
    .map((item) => {
      const qualified = item.containerName ? `${item.containerName}.${item.name}` : item.name;
      return `- ${item.kind} ${qualified} — ${item.location.path}:${item.location.line}:${item.location.column}`;
    })
    .join('\n');
}

export function formatCodeActions(
  filePath: string,
  line: number,
  actions: readonly CodeActionItem[],
): string {
  if (actions.length === 0) return `No code actions available at ${filePath}:${line}.`;
  return actions
    .map((action) => {
      const kind = action.kind ? ` [${action.kind}]` : '';
      const pref = action.isPreferred ? ' (preferred)' : '';
      return `- ${action.title}${kind}${pref}`;
    })
    .join('\n');
}

export function formatAppliedCodeAction(result: AppliedCodeActionResult): string {
  if (!result.applied) {
    return `Failed to apply "${result.title}": ${result.message ?? 'unknown error'}`;
  }
  const files =
    result.changedFiles.length > 0 ? result.changedFiles.join(', ') : '(no file changes)';
  return `Applied "${result.title}" — modified: ${files}`;
}

export function formatRenameResult(result: RenameResult): string {
  if (result.message && result.totalEdits === 0) {
    return result.message;
  }
  const header = result.dryRun
    ? `Rename preview -> '${result.newName}' (${result.totalEdits} edits across ${result.files.length} files; pass dryRun=false to apply):`
    : `Renamed to '${result.newName}' (${result.totalEdits} edits applied across ${result.files.length} files):`;
  const lines = [header];
  for (const file of result.files) {
    lines.push(`- ${file.path} (${file.editCount} ${file.editCount === 1 ? 'edit' : 'edits'})`);
  }
  return lines.join('\n');
}

export function formatDecompiledDocument(
  doc: DecompiledDocument | null,
  uri: string,
  maxLines = 400,
): string {
  if (!doc) {
    return `Could not decompile ${uri}.`;
  }
  const allLines = doc.code.split(/\r?\n/);
  const clipped = allLines.slice(0, Math.max(1, maxLines));
  const suffix =
    allLines.length > clipped.length
      ? `\n// ... (${allLines.length - clipped.length} more lines omitted)`
      : '';
  return `// ${doc.uri}\n\`\`\`${doc.language}\n${clipped.join('\n')}${suffix}\n\`\`\``;
}

export function formatCallHierarchy(
  items: readonly CallHierarchyItem[],
  direction: 'incoming' | 'outgoing',
): string {
  if (items.length === 0) return `No ${direction} calls found.`;
  return items
    .map((item) => {
      const detail = item.detail ? ` (${item.detail})` : '';
      const sites =
        item.callSites.length > 0
          ? ` [lines: ${item.callSites.map((s) => s.startLine).join(', ')}]`
          : '';
      return `- ${item.kind} ${item.name}${detail} — ${item.location.path}:${item.location.line}:${item.location.column}${sites}`;
    })
    .join('\n');
}

export function formatWorkspaceStatuses(statuses: readonly WorkspaceStatus[]): string {
  if (statuses.length === 0) return 'No active Kotlin workspaces.';
  return statuses
    .map((status) => {
      const lines = [
        `## ${status.workspaceRoot}`,
        `- engine: ${status.engine}`,
        `- phase: ${status.phase}`,
      ];
      if (status.buildTool) lines.push(`- buildTool: ${status.buildTool}`);
      if (status.indexDir) lines.push(`- indexDir: ${status.indexDir}`);
      if (status.error) lines.push(`- error: ${status.error}`);
      if (status.importWarnings && status.importWarnings.length > 0) {
        lines.push('- importWarnings:');
        for (const warning of status.importWarnings) {
          lines.push(`  - ${warning}`);
        }
      }
      if (status.recentImportLogs.length > 0) {
        const tail = status.recentImportLogs.slice(-8);
        lines.push('- recentLogs:');
        for (const entry of tail) {
          lines.push(`  ${entry}`);
        }
      }
      return lines.join('\n');
    })
    .join('\n\n');
}
