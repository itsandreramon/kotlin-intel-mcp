import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findSymbolColumnOnLine, resolveFilePosition } from '../../src/workspace/position.js';

const tempDirs: string[] = [];

function makeTempFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-pos-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'Sample.kt');
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('resolveFilePosition & findSymbolColumnOnLine', () => {
  it('snaps to exact identifier boundaries rather than substrings', () => {
    const line = '    val fooBar = foo + fooBar';
    // Should match standalone `foo` at column 18, not `foo` inside `fooBar` at column 9.
    expect(findSymbolColumnOnLine(line, 'foo')).toBe(18);
  });

  it('picks the occurrence closest to hintColumn when a symbol appears multiple times', () => {
    const line = '    val x = work(item) + other(item)';
    expect(findSymbolColumnOnLine(line, 'item', 15)).toBe(18);
    expect(findSymbolColumnOnLine(line, 'item', 33)).toBe(32);
  });

  it('resolves symbol without requiring column', () => {
    const file = makeTempFile('package demo\nfun greet(name: String) = name.length\n');
    const pos = resolveFilePosition({ path: file, line: 2, symbol: 'greet' });
    expect(pos).toEqual({ path: file, line: 2, column: 5 });
  });

  it('throws clear errors for missing files, out-of-bounds lines, or missing symbols without leaking file contents', () => {
    const file = makeTempFile('val apiKey = "TOP_SECRET_TOKEN_VALUE"\n');
    expect(() => resolveFilePosition({ path: `${file}.nope`, line: 1, column: 1 })).toThrow(
      /File not found/,
    );
    expect(() => resolveFilePosition({ path: file, line: 99, symbol: 'apiKey' })).toThrow(
      /out of bounds/,
    );
    let missingErr = '';
    try {
      resolveFilePosition({ path: file, line: 1, symbol: 'missing' });
    } catch (error) {
      missingErr = error instanceof Error ? error.message : String(error);
    }
    expect(missingErr).toMatch(/not found on/);
    expect(missingErr).not.toContain('TOP_SECRET_TOKEN_VALUE');
    expect(() => resolveFilePosition({ path: file, line: 1 })).toThrow(/Provide either/);
  });
});
