import * as fs from 'node:fs';
import * as path from 'node:path';

export type AuditCategory = 'read' | 'write' | 'lifecycle';
export type AuditOutcome = 'allowed' | 'denied' | 'error';

export interface AuditEvent {
  readonly timestamp: string;
  readonly tool: string;
  readonly category: AuditCategory;
  readonly outcome: AuditOutcome;
  readonly durationMs: number;
  readonly workspaceRoot?: string;
  readonly targets?: readonly string[];
  readonly detail?: string;
}

/**
 * Optional append-only structured JSONL audit logger for tool invocations and state changes.
 * Records metadata only (tool name, paths, workspace root, outcome) — never file contents or secrets.
 */
export class AuditLogger {
  private readonly filePath: string | undefined;

  constructor(filePath?: string) {
    this.filePath = filePath?.trim() ? path.resolve(filePath.trim()) : undefined;
  }

  get enabled(): boolean {
    return this.filePath !== undefined;
  }

  record(event: Omit<AuditEvent, 'timestamp'>): void {
    if (!this.filePath) return;

    const fullEvent: AuditEvent = {
      timestamp: new Date().toISOString(),
      ...event,
    };

    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.filePath, `${JSON.stringify(fullEvent)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[kotlin-intel-mcp] Failed to write audit log: ${msg}\n`);
    }
  }
}
