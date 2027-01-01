# kotlin-intel-mcp

Invisible, multi-repo **IntelliJ / K2 Kotlin code intelligence** (MCP server + CLI) for coding agents — works across **JVM, Android (AGP + Compose), and Kotlin Multiplatform (Android + iOS / SwiftPM cinterop)** with **no Docker, no Qodana, and no headless desktop IDE**.

## How it works

Register **one** global MCP server once across your coding agents. Agents simply pass any `.kt` / `.kts` / `.java` file path, and `kotlin-intel-mcp` handles everything transparently:

- **Auto-resolves workspace roots:** Finds the outer Gradle/Maven/Bazel root, promotes `includeBuild(...)` sub-builds (like `gradle/build-logic`) to the parent root, and keeps standalone sub-builds (like `sample/`) independent.
- **Auto-detects JDK & Android SDK:** Reads `.kotlin-intel.json`, `local.properties` (`sdk.dir`), `gradle/gradle-daemon-jvm.properties`, `.sdkmanrc`, `.java-version`, `JAVA_HOME`, and `ANDROID_HOME` so Android/AGP sync works even from minimal agent shells.
- **Shares one warm daemon per repo:** Launches JetBrains' official `kotlin-lsp` (`bin/intellij-server`) through its bundled native **`bin/lsp-router`** (`--multi-client --idle-timeout 20m`), so parallel agents share a single JVM and RocksDB index with zero lock conflicts.
- **Bounds RAM safely across repos:** LRU workspace pool (`maxActiveWorkspaces = 3`, `idleTimeoutMs = 20m`) with in-flight reference counting so active tool calls are never evicted mid-request.
- **Proactive file watching & deterministic readiness:** In persistent MCP `serve` sessions, a native recursive OS file watcher (`watchFiles: true`, opt-out via `KOTLIN_INTEL_WATCH=false`) debounces Kotlin/Java/Gradle/Maven/Bazel edits in the background and proactively pushes `didChange` / `didClose` + `workspace/didChangeWatchedFiles` while the agent is still thinking — skipping per-request workspace directory scans while still verifying on-disk freshness before every query. Waits for both Gradle/Maven import (`intellij/workspaceImportState: FINISHED`) **and** background `Indexing` (`$/progress`), streaming MCP `notifications/progress` during cold imports.
- **Agent-ergonomic & safe by default:** Supports `symbol` name snapping (eliminating LLM off-by-one column errors), MCP tool annotations (`readOnlyHint`, `destructiveHint`), `AbortSignal` → LSP `$/cancelRequest` cancellation, `dryRun: true` default on renames, and strict workspace-boundary + atomic-write enforcement on disk edits.
- **Pluggable `IntelEngine` interface:** Phase 1 wraps `kotlin-lsp`; alternative engines (e.g., `analysis-api-standalone`) can plug in without changing any MCP tool or agent config.

## Why not use `kotlin-lsp` standalone?

JetBrains' [`kotlin-lsp`](https://github.com/Kotlin/kotlin-lsp) is the engine under the hood — if you are a **human in VS Code, Neovim, Helix, or Zed**, use `kotlin-lsp` directly. `kotlin-intel-mcp` exists because **coding agents and CLI workflows** hit sharp protocol and lifecycle gaps when talking to raw `kotlin-lsp`:

| Capability | Raw `kotlin-lsp` standalone | `kotlin-intel-mcp` |
|---|---|---|
| **Agent interface** | Stateful LSP JSON-RPC over stdio/socket (not MCP, no CLI) | 13 native **MCP tools** (with `readOnlyHint`/`destructiveHint`) + **CLI** |
| **Multi-repo routing** | Caller must pick root & manage per-repo connections | Single global server; auto-detects outer Gradle/Maven/Bazel root (`includeBuild` vs standalone `sample/`), LRU pool bounds RAM |
| **Android / JDK setup** | Relies on caller's shell environment | Auto-detects JDK (`.sdkmanrc`, `gradle-daemon-jvm.properties`, `JAVA_HOME`) & Android SDK (`local.properties` `sdk.dir`, `ANDROID_HOME`) |
| **Cold import & indexing race** | `workspaceImportState: FINISHED` fires before `Indexing` ends — pulling diagnostics too early silently returns `[]` | Gates readiness on **both** import and `Indexing` `$/progress` + streams MCP `notifications/progress` so clients don't time out |
| **Agent disk edits** | Expects editor buffer `didOpen`/`didChange` notifications | Native recursive file watcher proactively warms the daemon during edits (`serve`) + `mtime`/SHA-256 disk sync before every query (~20–80ms warm) |
| **Position accuracy for LLMs** | 0-based `{ line, character }` — LLMs frequently miss columns by ±1–3 | 1-based positions + optional **`symbol` auto-snapping** (no column counting) |
| **Output size & signal** | Verbose LSP JSON (`data.psi`, raw URIs, library symbols mixed in) | Compact relative-path text with source line previews, project symbols sorted ahead of JARs |
| **Library decompilation** | Custom undocumented `executeCommand("decompile")` | First-class `kotlin_decompile` tool for `jar://` / `jrt://` URIs |
| **Safe refactoring** | Raw `WorkspaceEdit` JSON applied by caller | `kotlin_rename` (`dryRun: true` default) & `kotlin_apply_code_action` with workspace-boundary + atomic-write guards |
| **macOS path casing & multi-agent sharing** | `/repo` vs `/Repo` creates duplicate daemons / VFS mismatches | `fs.realpathSync.native` canonicalization + native `lsp-router` sharing (even shares a warm daemon with your editor!) |

## Prerequisites

1. **Node.js 26+**
2. **JetBrains `kotlin-lsp`:**
   ```bash
   brew install JetBrains/utils/kotlin-lsp
   ```
   *(Or run `npx -y kotlin-intel-mcp setup` to install the pinned `kotlin-lsp` release verified against embedded per-platform SHA-256 checksums into `~/.cache/kotlin-intel-mcp/kotlin-lsp/`. Use `setup --check` to inspect upstream versions without downloading, or `setup --update` to explicitly upgrade.)*

## Agent MCP Configuration

### Via `npx` (recommended)

```json
{
  "mcpServers": {
    "kotlin-intel": {
      "command": "npx",
      "args": ["-y", "kotlin-intel-mcp", "serve"]
    }
  }
}
```

### Via local checkout (`npm install && npm run build`)

```json
{
  "mcpServers": {
    "kotlin-intel": {
      "command": "node",
      "args": ["<path-to-repo>/dist/cli/main.js", "serve"]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.kotlin-intel]
command = "npx"
args = ["-y", "kotlin-intel-mcp", "serve"]
```

## Available MCP Tools (13)

All positions are **1-based** (`line`, optional `column`, optional `symbol` auto-snap) and paths are workspace-relative in output.

| Tool | Access | Purpose |
|---|---|---|
| `kotlin_diagnostics` | Read-only | K2 compiler errors/warnings + IntelliJ K2 inspections (honors `.idea/inspectionProfiles/`) |
| `kotlin_hover` | Read-only | Inferred K2 type, declaration signature, nullability, and KDoc |
| `kotlin_definition` | Read-only | Go to definition across project modules, composite builds, JARs, and KLIBs |
| `kotlin_type_definition` | Read-only | Jump to the type definition of an expression or symbol |
| `kotlin_implementations` | Read-only | Find subclasses, overrides, and `expect`/`actual` implementations |
| `kotlin_references` | Read-only | Find all semantic usages across the workspace |
| `kotlin_symbols` | Read-only | File symbol outline or fuzzy workspace symbol search (project files prioritized over JARs) |
| `kotlin_code_actions` | Read-only | List available IntelliJ quick fixes, intentions, and source actions |
| `kotlin_call_hierarchy` | Read-only | Inspect incoming callers or outgoing callees |
| `kotlin_decompile` | Read-only | Decompile a library URI (`jar://`, `jrt://`) via IntelliJ API Decompiler |
| `kotlin_apply_code_action` | Write | Apply a named IntelliJ quick fix / source action atomically inside the workspace |
| `kotlin_rename` | Write (`dryRun: true` default) | Cross-file semantic rename refactoring (preview by default; `dryRun: false` to apply) |
| `kotlin_workspace_status` | Lifecycle | Inspect active workspaces & import logs, or trigger `reload` / `clear_cache` |

## CLI Usage

Install globally to use the short **`kti`** command (or run via `npx -y kotlin-intel-mcp`):

```bash
npm install -g kotlin-intel-mcp
```

Every MCP tool is available as a short CLI subcommand (add `-j` / `--json` for raw structured output, `-s` / `--symbol <name>` to avoid counting columns, and `-a` / `--apply` to apply quick fixes or renames):

```bash
kti setup [--check | --update]
kti diag path/to/File.kt --severity warning
kti hov path/to/File.kt 29 -s MyService
kti def path/to/File.kt 18 -s Problems
kti dec path/to/repo "jar:///.../gradle-api.jar!/org/gradle/api/problems/Problems.class"
kti refs path/to/File.kt 39 -s computeTotal
kti sym path/to/File.kt
kti sym path/to/repo MyClassName -l 20
kti act path/to/File.kt 6 -a "Replace with dot call"
kti ren path/to/File.kt 4 welcome -s greet -a
kti calls path/to/File.kt 70 -s computeTotal -d incoming
kti st path/to/repo
```

*(Full command names `kotlin-intel-mcp`, `diagnostics`, `hover`, `definition`, `type-definition`, `implementations`, `references`, `symbols`, `actions`, `rename`, `decompile`, and `status` remain supported.)*

## Configuration

Optional global config at `~/.config/kotlin-intel-mcp/config.json` (or `KOTLIN_INTEL_*` env vars):

```json
{
  "maxActiveWorkspaces": 3,
  "idleTimeoutMs": 1200000,
  "importTimeoutMs": 180000,
  "requestTimeoutMs": 30000,
  "preferRouter": true,
  "autoDownload": true,
  "downloadAdditionalArtifacts": false,
  "watchFiles": true,
  "readOnly": false,
  "auditLogPath": "",
  "allowedRoots": []
}
```

Optional per-repo workspace-root override at `<repo>/.kotlin-intel.json` (strictly bounded within the repository root; executable toolchain paths like `JAVA_HOME` / `ANDROID_HOME` are only read from your environment or user-owned tooling, never from untrusted repo config):

```json
{
  "workspaceRoot": "."
}
```

See [SECURITY.md](SECURITY.md) for the security model, supply-chain guarantees (`npm-shrinkwrap.json`, pinned `kotlin-lsp` SHA-256 checksums, OIDC publishing), and trust boundaries. See [PLAN.md](PLAN.md) for the full architecture and [docs/kotlin-lsp-probe.md](docs/kotlin-lsp-probe.md) for verified JVM, KMP, and Android probe findings.
