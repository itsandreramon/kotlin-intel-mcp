import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { LspConnection } from './connection.js';

interface OpenDocumentState {
  readonly path: string;
  readonly uri: string;
  readonly languageId: string;
  version: number;
  mtimeMs: number;
  size: number;
  sha256: string;
}

export interface SyncedDocument {
  readonly path: string;
  readonly uri: string;
  readonly version: number;
  readonly changed: boolean;
}

export const MAX_SYNC_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB

const BUILD_FILE_NAMES = new Set([
  'settings.gradle.kts',
  'settings.gradle',
  'build.gradle.kts',
  'build.gradle',
  'gradle.properties',
  'libs.versions.toml',
  'pom.xml',
]);

/**
 * Synchronizes on-disk edits made by coding agents into an active LSP session via
 * `textDocument/didOpen`, `textDocument/didChange`, and `textDocument/didClose`.
 */
export class DiskDocumentSync {
  private readonly connection: LspConnection;
  private readonly openDocs = new Map<string, OpenDocumentState>();
  private buildFileFingerprints = new Map<string, string>();

  constructor(connection: LspConnection) {
    this.connection = connection;
  }

  ensureSynced(filePath: string): SyncedDocument {
    const realPath = normalizeFilePath(filePath);
    let fd: number;
    try {
      fd = fs.openSync(realPath, 'r');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new Error(`File not found: ${filePath}`);
      }
      if (code === 'EISDIR') {
        throw new Error(`Not a regular file: ${filePath}`);
      }
      throw error;
    }

    let stat: fs.Stats;
    let content: string;
    const existing = this.openDocs.get(realPath);
    try {
      stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error(`Not a regular file: ${filePath}`);
      }
      if (stat.size > MAX_SYNC_FILE_BYTES) {
        throw new Error(
          `Refusing to sync oversized file (${stat.size} bytes > ${MAX_SYNC_FILE_BYTES} bytes): ${filePath}`,
        );
      }

      if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
        return {
          path: realPath,
          uri: existing.uri,
          version: existing.version,
          changed: false,
        };
      }

      content = fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }

    const sha256 = hashText(content);

    if (!existing) {
      const uri = filePathToUri(realPath);
      const languageId = detectLanguageId(realPath);
      const state: OpenDocumentState = {
        path: realPath,
        uri,
        languageId,
        version: 1,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sha256,
      };
      this.openDocs.set(realPath, state);
      this.connection.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId,
          version: 1,
          text: content,
        },
      });
      return { path: realPath, uri, version: 1, changed: true };
    }

    existing.mtimeMs = stat.mtimeMs;
    existing.size = stat.size;
    if (existing.sha256 === sha256) {
      return { path: realPath, uri: existing.uri, version: existing.version, changed: false };
    }

    existing.sha256 = sha256;
    existing.version += 1;
    this.connection.sendNotification('textDocument/didChange', {
      textDocument: {
        uri: existing.uri,
        version: existing.version,
      },
      contentChanges: [{ text: content }],
    });
    return { path: realPath, uri: existing.uri, version: existing.version, changed: true };
  }

  /**
   * Synchronizes a single file if it is currently open in the LSP session.
   * Sends `didClose` if the file was deleted on disk, or `didChange` if its contents changed.
   */
  syncIfOpen(filePath: string): boolean {
    const realPath = normalizeFilePath(filePath);
    const existing = this.openDocs.get(realPath);
    if (!existing) return false;

    try {
      const result = this.ensureSynced(realPath);
      return result.changed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('File not found:')) {
        this.openDocs.delete(realPath);
        this.connection.sendNotification('textDocument/didClose', {
          textDocument: { uri: existing.uri },
        });
        return true;
      }
      return false;
    }
  }

  /** Re-syncs every open document whose file changed or was deleted on disk. */
  syncAllOpenDocuments(): number {
    let changes = 0;

    for (const docPath of [...this.openDocs.keys()]) {
      if (this.syncIfOpen(docPath)) {
        changes += 1;
      }
    }

    return changes;
  }

  snapshotBuildFiles(workspaceRoot: string): void {
    this.buildFileFingerprints = scanBuildFileFingerprints(workspaceRoot);
  }

  /**
   * Checks whether any Gradle/Maven build definition changed since the last snapshot.
   * Returns the list of changed/added/deleted build files and updates the stored snapshot.
   */
  detectChangedBuildFiles(workspaceRoot: string): string[] {
    const current = scanBuildFileFingerprints(workspaceRoot);
    const changed: string[] = [];

    for (const [file, fp] of current) {
      if (this.buildFileFingerprints.get(file) !== fp) {
        changed.push(file);
      }
    }
    for (const file of this.buildFileFingerprints.keys()) {
      if (!current.has(file)) {
        changed.push(file);
      }
    }

    if (changed.length > 0) {
      this.buildFileFingerprints = current;
    }
    return changed;
  }

  closeAll(): void {
    for (const state of this.openDocs.values()) {
      this.connection.sendNotification('textDocument/didClose', {
        textDocument: { uri: state.uri },
      });
    }
    this.openDocs.clear();
  }
}

export function filePathToUri(filePath: string): string {
  return pathToFileURL(normalizeFilePath(filePath)).href;
}

export function uriToDisplayPath(uri: string, workspaceRoot?: string): string {
  if (uri.startsWith('file://')) {
    try {
      const absPath = fileURLToPath(uri);
      if (workspaceRoot) {
        const rel = path.relative(workspaceRoot, absPath);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          return rel;
        }
      }
      return absPath;
    } catch {
      return uri;
    }
  }
  return uri;
}

export function normalizeFilePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function detectLanguageId(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.kt':
    case '.kts':
      return 'kotlin';
    case '.java':
      return 'java';
    case '.xml':
      return 'xml';
    case '.toml':
      return 'toml';
    case '.gradle':
      return 'groovy';
    case '.json':
      return 'json';
    default:
      return 'plaintext';
  }
}

function hashText(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function scanBuildFileFingerprints(workspaceRoot: string): Map<string, string> {
  const result = new Map<string, string>();
  const skipDirs = new Set([
    '.git',
    '.gradle',
    '.idea',
    '.kotlin',
    '.swiftpm-locks',
    'build',
    'node_modules',
    'DerivedData',
  ]);

  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) {
          walk(path.join(dir, entry.name), depth + 1);
        }
        continue;
      }
      if (!entry.isFile() || !BUILD_FILE_NAMES.has(entry.name)) continue;

      const full = path.join(dir, entry.name);
      try {
        const stat = fs.statSync(full);
        result.set(full, `${stat.mtimeMs}:${stat.size}`);
      } catch {
        // Ignore transient files.
      }
    }
  };

  walk(workspaceRoot, 0);
  return result;
}
