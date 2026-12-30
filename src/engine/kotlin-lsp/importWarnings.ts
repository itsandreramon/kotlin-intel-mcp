const MAX_IMPORT_WARNINGS = 20;
const MAX_WARNING_LENGTH = 400;
const BUILD_FAILURE_LOOKAHEAD_LINES = 8;

/**
 * Incrementally extracts partial or full build-import failures from LSP `intellij/importLog` lines
 * so dropped subprojects or model-builder exceptions stay visible even after long stack traces
 * evict them from the recent-logs ring buffer.
 */
export class ImportWarningCollector {
  private readonly collected: string[] = [];
  private readonly seen = new Set<string>();
  private pendingHeader: string | undefined;
  private buildFailureLookahead = 0;

  reset(): void {
    this.collected.length = 0;
    this.seen.clear();
    this.pendingHeader = undefined;
    this.buildFailureLookahead = 0;
  }

  pushLine(rawLine: string): void {
    const line = stripAnsi(rawLine).trim();
    if (!line) return;

    if (this.pendingHeader !== undefined) {
      const header = this.pendingHeader;
      this.pendingHeader = undefined;
      if (isCauseLine(line)) {
        this.record(`${header} — ${line}`);
        return;
      }
      this.record(header);
    }

    if (this.buildFailureLookahead > 0) {
      this.buildFailureLookahead -= 1;
      if (line.startsWith('> ')) {
        this.buildFailureLookahead = 0;
        this.record(`Build import failed: ${line.slice(2).trim()}`);
        return;
      }
      if (this.buildFailureLookahead === 0) {
        this.record('Build import failed with an exception (see recentImportLogs)');
      }
    }

    if (
      line.includes('Failed to build the model of ') ||
      line.startsWith('e: org.jetbrains.kotlin.gradle.plugin.ide.') ||
      line.startsWith('Could not resolve all ') ||
      line.startsWith('A problem occurred configuring ') ||
      line.startsWith('A problem occurred evaluating ')
    ) {
      this.pendingHeader = line;
      return;
    }

    if (line === 'FAILURE: Build failed with an exception.') {
      this.buildFailureLookahead = BUILD_FAILURE_LOOKAHEAD_LINES;
      return;
    }

    if (line.startsWith('[ERROR] Failed to execute goal ')) {
      this.record(line);
    }
  }

  warnings(): string[] {
    if (this.pendingHeader === undefined) {
      return [...this.collected];
    }
    const pending = truncateWarning(this.pendingHeader);
    if (this.seen.has(pending) || this.collected.length >= MAX_IMPORT_WARNINGS) {
      return [...this.collected];
    }
    return [...this.collected, pending];
  }

  private record(message: string): void {
    if (this.collected.length >= MAX_IMPORT_WARNINGS) return;
    const normalized = truncateWarning(message);
    if (this.seen.has(normalized)) return;
    this.seen.add(normalized);
    this.collected.push(normalized);
  }
}

/** Convenience helper to extract import warnings from a complete log transcript. */
export function extractImportWarnings(lines: readonly string[]): string[] {
  const collector = new ImportWarningCollector();
  for (const line of lines) {
    collector.pushLine(line);
  }
  return collector.warnings();
}

function isCauseLine(line: string): boolean {
  if (line.startsWith('Caused by:') || line.startsWith('> ')) return true;
  const colonIdx = line.indexOf(':');
  if (colonIdx <= 0 || colonIdx > 140) return false;
  const prefix = line.slice(0, colonIdx);
  if (prefix.includes(' ')) return false;
  return prefix.endsWith('Exception') || prefix.endsWith('Error');
}

function truncateWarning(text: string): string {
  if (text.length <= MAX_WARNING_LENGTH) return text;
  return `${text.slice(0, MAX_WARNING_LENGTH - 3)}...`;
}

function stripAnsi(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x1b && text[i + 1] === '[') {
      let j = i + 2;
      while (j < text.length) {
        const code = text.charCodeAt(j);
        j += 1;
        if (code >= 0x40 && code <= 0x7e) break;
      }
      i = j - 1;
    } else {
      out += text[i];
    }
  }
  return out;
}
