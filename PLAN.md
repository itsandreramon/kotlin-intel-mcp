# `kotlin-intel-mcp` — Invisible Multi-Repo IntelliJ Code Intelligence for Coding Agents

**Date:** 2026-12-30  
**Repository:** `https://github.com/itsandreramon/kotlin-intel-mcp` (private)  
**Stack:** TypeScript (Node 26+, ESM, strict mode), `@modelcontextprotocol/sdk`, JSON-RPC 2.0 over stdio  

---

## 1. Problem & Goal

Coding agents (`agy`, Claude Code, Codex, OpenCode) normally fall back to regex search (`grep`) and full Gradle compiles to understand Kotlin / KMP / Android codebases. Existing IntelliJ-based alternatives all break the "it should just work" bar:

- **Headless IntelliJ (`remote-dev-server`) / IDE MCP:** Tied to whatever single project is open, collides on IDE `.lock` / ports across repos, heavy RAM, manual lifecycle.
- **Qodana / `inspect.sh`:** Batch-only, slow cold starts, Docker or full IDE required, no interactive IntelliSense (`hover`, `definition`, `references`, `quick_fix`).
- **Raw `kotlin-lsp`:** Requires LSP framing, pull-based `textDocument/diagnostic`, explicit `didOpen`/`didChange` buffer synchronization for agent edits on disk, deterministic wait for `intellij/workspaceImportState` (`FINISHED`), and per-workspace orchestration.

**Goal:** Register **one** global MCP server (and optional CLI) once. From that point on, any agent working in **any** Kotlin / JVM / Android / KMP repo calls simple file-path tools (`diagnostics`, `hover`, `definition`, `references`, `implementations`, `symbols`, `quick_fixes`) and gets real IntelliJ K2 code intelligence transparently — **no Docker, no Qodana, no headless IDE, no manual opening/closing of projects, no port management.**

---

## 2. High-Level Architecture

```
  Coding Agents (Antigravity CLI / Claude Code / Codex / OpenCode / Shell CLI)
                                    │
                     Single global MCP (stdio) or CLI
                                    ▼
  ┌──────────────────────────────────────────────────────────────────────┐
  │                       kotlin-intel-mcp Broker                        │
  │                                                                      │
  │  1. Workspace Resolver   file path → outer Gradle/Maven/Git root     │
  │  2. Engine Pool (LRU)    1 worker per active repo, max N hot,        │
  │                          idle TTL eviction, crash recovery           │
  │  3. Disk Sync Layer      reads latest disk mtime/content before      │
  │                          every query → LSP didOpen/didChange         │
  │  4. Readiness Gate       waits on intellij/workspaceImportState      │
  │                          (FINISHED) + streams progress/errors        │
  │  5. Binary Bootstrapper  resolves `kotlin-lsp` on PATH / Homebrew,   │
  │                          or auto-downloads JetBrains archive + SHA   │
  └───────────────────────────────┬──────────────────────────────────────┘
                                  │  Pluggable `IntelEngine` interface
              ┌───────────────────┴───────────────────┐
              ▼                                       ▼
  ┌───────────────────────────┐         ┌──────────────────────────────┐
  │  Phase 1: KotlinLspEngine │         │  Phase 2 (Fallback):         │
  │  JetBrains `kotlin-lsp`   │         │  AnalysisApiEngine           │
  │  via bundled `lsp-router` │         │  Kotlin Analysis API         │
  │  (shared daemon per repo, │         │  Standalone + Gradle KMP     │
  │   multi-agent safe,       │         │  workspace model dump        │
  │   IntelliJ K2 inspections)│         │  (for KMP/AGP/Beta edge cases)│
  └───────────────────────────┘         └──────────────────────────────┘
```

### Key Discovery: JetBrains `lsp-router`

`Kotlin/kotlin-lsp` (`v271.6135.0+`) ships `bin/lsp-router` right next to `bin/intellij-server`. Speaking LSP over stdio to:

```
lsp-router --server-launcher <path-to-intellij-server> -- [serverArgs...]
```

gives us **shared daemonization per workspace for free**:
- Multiple agents (or VS Code + Antigravity + Claude Code) touching the same repo share **one** warm `intellij-server` daemon and **one** RocksDB index (zero duplicate JVMs, zero index lock corruption).
- `lsp-router` manages the socket, multi-client multiplexing, and idle daemon shutdown automatically.
- Fallback: if `lsp-router` is absent in a custom install, fall back cleanly to spawning `intellij-server --stdio` directly.

---

## 3. Core Design Decisions

### 3.1 Workspace Root Resolution (KMP & Composite-Build Aware)
Walking up from a target `.kt` / `.kts` / `.java` file:
1. Collect every ancestor containing `settings.gradle.kts`, `settings.gradle`, `pom.xml`, or `.git`.
2. **Avoid nested `includeBuild` traps:** If an ancestor `settings.gradle.kts` lives inside a subdirectory (e.g., `gradle/build-logic/settings.gradle.kts`) whose parent directory also has a `settings.gradle.kts` (within the same `.git` root), always select the **outermost** Gradle root inside the Git repository.
3. Cache `directory → WorkspaceRoot` mappings in memory; invalidate on structural changes.
4. Detect JDK per repo automatically in priority order:
   1. Repo config override (`.kotlin-intel.json` if present)
   2. `gradle/gradle-daemon-jvm.properties` / `.sdkmanrc` / `.java-version`
   3. `JAVA_HOME` / active `java` on `$PATH`

### 3.2 Zero-Config `kotlin-lsp` Discovery & Auto-Bootstrap
Resolve the server binary in order:
1. `KOTLIN_INTEL_LSP_PATH` environment variable (explicit override)
2. `kotlin-lsp` on `$PATH` (e.g., `brew install JetBrains/utils/kotlin-lsp`, following symlinks to find sibling `lsp-router`)
3. Managed cache `~/.cache/kotlin-intel-mcp/kotlin-lsp/<version>/bin/intellij-server`
4. Optional auto-install (`kotlin-intel-mcp setup` or automatic on first run when `autoDownload: true`): fetches latest release metadata from `Kotlin/kotlin-lsp`, downloads the platform archive (`aarch64.sit` / `.sit` / `.tar.gz` / `.win.zip`), verifies the official `.sha256` checksum, unpacks into `~/.cache/kotlin-intel-mcp/kotlin-lsp/`, and sets executable bits.

### 3.3 Deterministic Readiness & Protocol Integration (`KotlinLspEngine`)
Based on `Kotlin/kotlin-lsp`'s actual protocol (`vscode-extension-core`):
- **Initialization options:**
  - `importInspectionProfile: true` (honors each repo's `.idea/inspectionProfiles/` automatically)
  - `projects`: `ConfiguredProject` entry (`type: "gradle"`, `path`, `'java-home'`, `downloadAdditionalArtifacts: false` configurable for fast agent indexing)
- **Readiness gate (no arbitrary sleeps):**
  - Register notification listeners **before** sending `initialize` so fast cached imports are never missed.
  - Track `intellij/workspaceImportState` (`phase === 'FINISHED'`), `intellij/workspaceImportStatus` (detects build-tool conflicts), and `intellij/importLog` (ring buffer of last 200 lines for actionable error messages if Gradle import fails).
  - Persist `capabilities.experimental.indexDir` per repo so `clear_cache` can cleanly recover a wedged RocksDB index while the worker is stopped.
- **Disk-to-LSP Document Synchronization:**
  - Agents edit files directly on disk (via `edit_file` / `write_file` / `git`), not through an IDE buffer.
  - Before any file-scoped LSP query (`diagnostic`, `hover`, `definition`, `references`, `codeAction`), the broker checks `fs.stat(file)` (`mtimeMs` + `size` + content hash) against its open-document table:
    - Not open yet → send `textDocument/didOpen` with current disk content.
    - Modified on disk → send `textDocument/didChange` (full text, incremented version) + `workspace/didChangeWatchedFiles` for newly created/deleted files.
  - Watch build-definition files (`settings.gradle*`, `build.gradle*`, `gradle/libs.versions.toml`, `gradle.properties`) and mark workspace dirty → trigger workspace reload on next query.

### 3.4 Multi-Repo Pool & Resource Guardrails
- Default limits (configurable via `~/.config/kotlin-intel-mcp/config.json` or env vars):
  - `maxActiveWorkspaces`: `3` (LRU eviction closes the oldest idle client connection; `lsp-router` shuts down idle daemons automatically)
  - `idleTimeoutMs`: `20 * 60 * 1000` (20 minutes)
  - `importTimeoutMs`: `180_000` (3 minutes for cold Gradle sync)
  - `requestTimeoutMs`: `30_000` (30 seconds per LSP query)
- **Non-blocking status reporting:** If a repo is still running a cold Gradle import beyond a short wait budget (e.g., `waitForReadyMs` parameter, default `60_000`), return a structured `indexing` response with recent `intellij/importLog` progress instead of hanging the agent indefinitely.
- **Crash & license-exit handling:** Detect exit code `7` (JetBrains expired alpha build) and return an actionable message (`brew upgrade kotlin-lsp` / `kotlin-intel-mcp setup --update`).

---

## 4. Pluggable `IntelEngine` Interface

All MCP tools and CLI commands speak exclusively to `IntelEngine`, never raw LSP types:

```ts
export interface IntelEngine {
  readonly kind: 'kotlin-lsp' | 'analysis-api';
  readonly workspaceRoot: string;

  start(): Promise<void>;
  waitUntilReady(timeoutMs?: number): Promise<WorkspaceStatus>;
  stop(): Promise<void>;
  reloadWorkspace(): Promise<WorkspaceStatus>;
  clearCacheAndRestart(): Promise<WorkspaceStatus>;

  getDiagnostics(files: string[], options?: DiagnosticsOptions): Promise<DiagnosticResult[]>;
  getHover(location: FilePosition): Promise<HoverResult | null>;
  getDefinitions(location: FilePosition): Promise<SymbolLocation[]>;
  getImplementations(location: FilePosition): Promise<SymbolLocation[]>;
  getReferences(location: FilePosition, includeDeclaration?: boolean): Promise<SymbolLocation[]>;
  getDocumentSymbols(file: string): Promise<DocumentSymbolItem[]>;
  searchWorkspaceSymbols(query: string, limit?: number): Promise<WorkspaceSymbolItem[]>;
  getCodeActions(file: string, range: LineRange): Promise<CodeActionItem[]>;
  getCallHierarchy(location: FilePosition, direction: 'incoming' | 'outgoing'): Promise<CallHierarchyItem[]>;
}
```

---

## 5. Agent-Facing Tool Surface (MCP + CLI)

Designed to minimize token bloat for LLMs — 1-based line/column coordinates, relative paths, compact structured output, hard caps on result counts:

| MCP Tool / CLI Subcommand | Purpose | Key Parameters |
|---|---|---|
| `kotlin_diagnostics` | IntelliJ errors, warnings & K2 inspections (pull `textDocument/diagnostic`) | `paths: string[]`, `severity?: "error" \| "warning" \| "all"`, `includeRelated?: boolean` |
| `kotlin_hover` | Inferred K2 type, signature, nullability, KDoc | `path`, `line`, `column` (or `symbol` helper) |
| `kotlin_definition` | Go to definition (handles decompiled JAR/KLIB sources cleanly) | `path`, `line`, `column` |
| `kotlin_implementations` | Find subclasses / `actual` / interface implementations (even for library types) | `path`, `line`, `column` |
| `kotlin_references` | Find all semantic usages across the workspace | `path`, `line`, `column`, `limit?` |
| `kotlin_symbols` | Outline a file or fuzzy-search workspace symbols | `path` OR (`workspace`, `query`), `limit?` |
| `kotlin_code_actions` | List IntelliJ quick fixes / organize imports (optionally apply edits) | `path`, `line`, `endLine?`, `applyTitle?` |
| `kotlin_call_hierarchy` | Incoming callers or outgoing callees | `path`, `line`, `column`, `direction` |
| `kotlin_workspace_status` | Inspect active workspaces, import state, last import logs, reload/clear cache | `path?`, `action?: "status" \| "reload" \| "clear_cache"` |

**CLI parity:** Every tool is also runnable directly from a terminal for quick debugging or non-MCP agents:
```bash
kotlin-intel-mcp serve                      # MCP server over stdio (default)
kotlin-intel-mcp diagnostics path/to/Foo.kt # One-shot CLI check (reuses warm lsp-router daemon!)
kotlin-intel-mcp hover path/to/Foo.kt 42:18
kotlin-intel-mcp status
kotlin-intel-mcp setup                      # Verify or install kotlin-lsp
```

---

## 6. Phased Implementation Plan

### Phase 0 — Repository Bootstrap & Empirical Probe (Day 1)
- [x] Create private repo `github.com/itsandreramon/kotlin-intel-mcp` (unsigned commits, `itsandreramon` identity).
- [x] Scaffold TypeScript (Node 26, ESM, TypeScript 7 strict mode, Vitest).
- [x] Install `kotlin-lsp` (`brew install JetBrains/utils/kotlin-lsp`, `v271.6135.0`) and run empirical smoke probes against:
  1. Pure JVM/Gradle plugin project (Gradle 9.9.4, Kotlin 2.5.0)
  2. KMP + Android + iOS SwiftPM cinterop library (AGP 9, Kotlin `2.5.20-Beta1`)
  3. Multi-module Android + Jetpack Compose app (135 Gradle tasks)
- [x] Record exact findings (supported flags, `lsp-router` behavior, `Importing` vs `Indexing` readiness race, macOS `realpathSync.native`, KMP/iOS/Android diagnostic quality) in `docs/kotlin-lsp-probe.md`.

### Phase 1 — Core Broker + `KotlinLspEngine` MVP (Days 2–4)
- [x] **JSON-RPC 2.0 / LSP framing client** (`src/lsp/connection.ts`): Content-Length framing, request/response correlation, cancellation, timeouts, notification routing, server→client request handling.
- [x] **Binary resolver & `lsp-router` launcher** (`src/engine/kotlin-lsp/binary.ts`): PATH/Homebrew detection, symlink resolution to sibling `lsp-router` with `--idle-timeout`, fallback to `intellij-server --stdio`, exit-code classification.
- [x] **Workspace resolver, JDK & Android SDK detector** (`src/workspace/resolver.ts`): outer Gradle root detection (promoting `includeBuild`s, keeping standalone sub-builds separate), `local.properties` `sdk.dir` / `ANDROID_HOME`, `.sdkmanrc` / `gradle-daemon-jvm.properties` / `JAVA_HOME`.
- [x] **Disk sync & document tracker** (`src/lsp/documentSync.ts`): lazy `didOpen`, mtime/SHA-1-based `didChange`, `didClose`, `didChangeWatchedFiles` on build-file edits.
- [x] **`KotlinLspEngine`** (`src/engine/kotlin-lsp/engine.ts`): `initialize` with `importInspectionProfile: true`, combined `intellij/workspaceImportState` + `$/progress` Indexing readiness gate, pull `textDocument/diagnostic`, `hover`, `definition`, `typeDefinition`, `implementation`, `references`, `documentSymbol`, `workspace/symbol`, `codeAction` + `applyCodeAction`, `callHierarchy`.
- [x] **Multi-repo LRU `WorkspacePool`** (`src/broker/pool.ts`): auto-route by file path, lazy start, LRU eviction, idle reaper, graceful `SIGINT`/`SIGTERM` shutdown.

### Phase 2 — MCP Server, CLI & Agent Integration (Days 5–6)
- [x] **MCP stdio server** (`src/mcp/server.ts`): register all 10 tools with strict Zod input schemas, 1-based line/column conversion, compact token-efficient formatting.
- [x] **CLI commands** (`src/cli/main.ts`): `serve`, `diagnostics`, `hover`, `definition`, `type-definition`, `implementations`, `references`, `symbols`, `actions`, `calls`, `status`, `reload`, `setup`.
- [x] **Auto-bootstrap installer** (`src/engine/kotlin-lsp/installer.ts`): SHA-256-verified download of JetBrains standalone `kotlin-server` archive when Homebrew isn't present.
- [x] **Agent config presets & docs**: ready-to-paste MCP configs for Antigravity CLI, Claude Code, Codex, and OpenCode in `README.md`.

### Phase 3 — Hardening & Real-World KMP Testing (Days 7–8)
- [x] Live E2E verification against JVM Gradle, KMP Android+iOS SwiftPM cinterop, multi-module Android/Compose, and a temp Gradle fixture exercising compiler errors, IntelliJ `RedundantIf` inspection, quick-fix application to disk, and warm reload.
- [x] Unit test suite (`test/`) covering workspace resolution, LSP framing, disk sync, LRU pool eviction, spawn/installer/text-edits, and MCP formatters.
- [ ] Optional automated CI integration test fixture & stress test for rapid 4+ repo LRU switching.

### Phase 4 — Optional `AnalysisApiEngine` Fallback (Only if Phase 0/3 reveals KMP/AGP/Beta gaps)
- [ ] Only build if `kotlin-lsp` fails on `iosMain` KLIBs, AGP 9, or Kotlin Beta/RC versions.
- [ ] Small Gradle init script (`gradle/dump-kmp-model.init.gradle.kts`) exporting per-source-set roots, JARs, KLIBs, `dependsOn`, and compiler options as JSON.
- [ ] Thin JVM sidecar (`sidecar-analysis-api/`) embedding `analysis-api-standalone` (`buildStandaloneAnalysisAPISession`) speaking a simple JSON-RPC subset to the TypeScript broker, implementing the exact same `IntelEngine` interface.
- [ ] Optionally port high-value Apache-2.0 single-file K2 inspections from `intellij-community/plugins/kotlin/code-insight/inspections-k2`.

---

## 7. Repository Structure

```text
kotlin-intel-mcp/
├── AGENTS.md
├── PLAN.md
├── README.md
├── package.json
├── tsconfig.json
├── .gitignore
├── src/
│   ├── cli/
│   │   └── main.ts                  # `serve`, `diagnostics`, `hover`, `status`, `setup`
│   ├── mcp/
│   │   ├── server.ts                # MCP stdio server & tool registration
│   │   └── formatters.ts            # Compact LLM-friendly output formatting
│   ├── broker/
│   │   ├── pool.ts                  # Multi-repo LRU engine pool & idle reaper
│   │   └── config.ts                # ~/.config/kotlin-intel-mcp/config.json + env
│   ├── workspace/
│   │   ├── resolver.ts              # Outer Gradle/Maven/Git root + JDK detection
│   │   └── watcher.ts               # Build-file change detection
│   ├── engine/
│   │   ├── types.ts                 # Pluggable IntelEngine interface & domain DTOs
│   │   └── kotlin-lsp/
│   │       ├── binary.ts            # PATH/Homebrew/cache discovery & lsp-router args
│   │       ├── installer.ts         # Optional SHA-256 verified archive bootstrap
│   │       └── engine.ts            # KotlinLspEngine implementation
│   └── lsp/
│       ├── connection.ts            # JSON-RPC 2.0 Content-Length stdio transport
│       └── documentSync.ts          # Disk mtime/hash → didOpen/didChange sync
└── test/
    ├── workspace/
    ├── lsp/
    └── integration/
```

---

## 8. Non-Goals (Keeping Scope Sharp)
- No Docker, Qodana, or headless desktop IntelliJ IDE management.
- No editor UI, DAP debugger, or live keystroke-by-keystroke completion streaming.
- No forking or building `intellij-community` from source.
