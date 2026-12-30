import * as fs from 'node:fs';
import type { FilePosition } from '../engine/types.js';

export interface PositionInput {
  readonly path: string;
  readonly line: number;
  readonly column?: number;
  readonly symbol?: string;
}

/**
 * Resolves a 1-based file position, optionally snapping to a named `symbol` on `line`
 * so coding agents never suffer from off-by-one column counting errors.
 */
export function resolveFilePosition(input: PositionInput): FilePosition {
  if (!fs.existsSync(input.path)) {
    throw new Error(`File not found: ${input.path}`);
  }
  if (input.line < 1 || !Number.isInteger(input.line)) {
    throw new Error(`Invalid 1-based line number: ${input.line}`);
  }

  if (input.symbol && input.symbol.trim().length > 0) {
    const content = fs.readFileSync(input.path, 'utf8');
    const lines = content.split(/\r?\n/);
    const lineText = lines[input.line - 1];
    if (lineText === undefined) {
      throw new Error(
        `Line ${input.line} is out of bounds for ${input.path} (file has ${lines.length} lines).`,
      );
    }
    const resolvedCol = findSymbolColumnOnLine(lineText, input.symbol.trim(), input.column);
    if (resolvedCol === undefined) {
      throw new Error(
        `Symbol '${input.symbol}' not found on ${input.path}:${input.line} (${lineText.trim()}).`,
      );
    }
    return { path: input.path, line: input.line, column: resolvedCol };
  }

  if (input.column === undefined || !Number.isInteger(input.column) || input.column < 1) {
    throw new Error(
      `Provide either a 1-based 'column' or a 'symbol' name for ${input.path}:${input.line}.`,
    );
  }

  return { path: input.path, line: input.line, column: input.column };
}

/**
 * Finds the 1-based column of `symbol` inside `lineText`.
 * Prefers exact identifier-boundary matches; if multiple matches exist and `hintColumn` is given,
 * picks the match closest to `hintColumn`.
 */
export function findSymbolColumnOnLine(
  lineText: string,
  symbol: string,
  hintColumn?: number,
): number | undefined {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordRegex = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'gu');
  const wordMatches: number[] = [];
  for (const match of lineText.matchAll(wordRegex)) {
    if (match.index !== undefined) {
      wordMatches.push(match.index + 1);
    }
  }

  if (wordMatches.length > 0) {
    return pickClosestColumn(wordMatches, hintColumn);
  }

  const rawMatches: number[] = [];
  let start = 0;
  while (true) {
    const idx = lineText.indexOf(symbol, start);
    if (idx === -1) break;
    rawMatches.push(idx + 1);
    start = idx + 1;
  }

  if (rawMatches.length > 0) {
    return pickClosestColumn(rawMatches, hintColumn);
  }

  return undefined;
}

function pickClosestColumn(candidates: readonly number[], hintColumn?: number): number {
  if (hintColumn === undefined || candidates.length === 1) {
    return candidates[0]!;
  }
  let best = candidates[0]!;
  let bestDist = Math.abs(best - hintColumn);
  for (let i = 1; i < candidates.length; i += 1) {
    const col = candidates[i]!;
    const dist = Math.abs(col - hintColumn);
    if (dist < bestDist) {
      best = col;
      bestDist = dist;
    }
  }
  return best;
}
