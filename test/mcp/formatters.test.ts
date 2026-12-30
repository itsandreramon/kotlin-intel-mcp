import { describe, expect, it } from 'vitest';
import {
  formatAppliedCodeAction,
  formatCodeActions,
  formatDiagnostics,
  formatDocumentSymbols,
  formatLocations,
  formatWorkspaceStatuses,
  formatWorkspaceSymbols,
} from '../../src/mcp/formatters.js';

describe('MCP formatters', () => {
  it('formats diagnostics with severity, source/code, and related locations', () => {
    const out = formatDiagnostics([
      {
        path: 'src/Greeter.kt',
        diagnostics: [
          {
            path: 'src/Greeter.kt',
            line: 5,
            column: 25,
            endLine: 5,
            endColumn: 37,
            severity: 'error',
            source: 'Kotlin',
            code: 'INITIALIZER_TYPE_MISMATCH',
            message: "Initializer type mismatch: expected 'Int', actual 'String'.",
            related: [
              { path: 'src/Greeter.kt', line: 5, column: 13, message: 'Declared type Int' },
            ],
          },
          {
            path: 'src/Greeter.kt',
            line: 7,
            column: 20,
            endLine: 7,
            endColumn: 52,
            severity: 'warning',
            code: 'RedundantIf',
            message: "Redundant 'if' statement",
          },
        ],
      },
    ]);

    expect(out).toContain('## src/Greeter.kt (2)');
    expect(out).toContain(
      '- ERROR src/Greeter.kt:5:25 [Kotlin:INITIALIZER_TYPE_MISMATCH] Initializer type mismatch',
    );
    expect(out).toContain('  - related src/Greeter.kt:5:13: Declared type Int');
    expect(out).toContain("- WARNING src/Greeter.kt:7:20 [RedundantIf] Redundant 'if' statement");
  });

  it('avoids duplicate colons when LSP detail already begins with colon or parenthesis', () => {
    const out = formatDocumentSymbols('src/Sample.kt', [
      {
        name: 'Sample',
        kind: 'class',
        line: 1,
        endLine: 10,
        children: [
          { name: 'id', kind: 'property', detail: ': String', line: 2, endLine: 2 },
          { name: 'run', kind: 'method', detail: '(Int): Unit', line: 4, endLine: 8 },
          { name: 'tag', kind: 'constant', detail: 'String', line: 9, endLine: 9 },
        ],
      },
    ]);

    expect(out).toContain('  - property id: String (L2-L2)');
    expect(out).toContain('  - method run(Int): Unit (L4-L8)');
    expect(out).toContain('  - constant tag: String (L9-L9)');
  });

  it('truncates long location lists cleanly', () => {
    const locs = Array.from({ length: 5 }, (_, i) => ({
      path: `src/F${i}.kt`,
      uri: `file:///repo/src/F${i}.kt`,
      line: i + 1,
      column: 1,
      preview: `val x${i} = ${i}`,
    }));

    const out = formatLocations(locs, 'empty', 2);
    expect(out).toContain('- src/F0.kt:1:1  val x0 = 0');
    expect(out).toContain('- src/F1.kt:2:1  val x1 = 1');
    expect(out).toContain('... (3 more results omitted)');
  });

  it('formats workspace symbols, code actions, and applied results', () => {
    expect(
      formatWorkspaceSymbols('Foo', [
        {
          name: 'Foo',
          kind: 'class',
          containerName: 'com.example',
          location: { path: 'src/Foo.kt', uri: 'file:///repo/src/Foo.kt', line: 3, column: 7 },
        },
      ]),
    ).toBe('- class com.example.Foo — src/Foo.kt:3:7');

    expect(
      formatCodeActions('src/Foo.kt', 6, [
        { title: 'Replace with dot call', kind: 'quickfix', isPreferred: true },
      ]),
    ).toBe('- Replace with dot call [quickfix] (preferred)');

    expect(
      formatAppliedCodeAction({
        title: 'Replace with dot call',
        applied: true,
        changedFiles: ['src/Foo.kt'],
      }),
    ).toBe('Applied "Replace with dot call" — modified: src/Foo.kt');
  });

  it('surfaces partial workspace import warnings in diagnostics and status output', () => {
    const status = {
      workspaceRoot: '/repo',
      engine: 'kotlin-lsp' as const,
      phase: 'ready' as const,
      buildTool: 'gradle',
      importWarnings: [
        '[LSP Kotlin Multiplatform import] Failed to build the model of :core — java.lang.IllegalArgumentException: missing dir',
      ],
      recentImportLogs: ['BUILD SUCCESSFUL in 1s', 'Workspace imported successfully'],
    };

    const diagOut = formatDiagnostics([{ path: 'core/src/Main.kt', diagnostics: [] }], status);
    expect(diagOut).toContain('workspace import had partial failures in /repo');
    expect(diagOut).toContain('Failed to build the model of :core');
    expect(diagOut).toContain('No diagnostics found in core/src/Main.kt.');

    const statusOut = formatWorkspaceStatuses([status]);
    expect(statusOut).toContain('- importWarnings:');
    expect(statusOut).toContain('Failed to build the model of :core');
  });
});
