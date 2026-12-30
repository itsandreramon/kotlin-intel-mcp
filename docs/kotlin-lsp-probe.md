# `kotlin-lsp` Empirical Probe Notes (`v271.6135.0`)

**Date:** 2026-12-30  
**Tested binary:** `brew install JetBrains/utils/kotlin-lsp` → `271.6135.0` (macOS ARM64, bundled JBR, `bin/intellij-server` + native `bin/lsp-router`)

## 1. Compatibility Matrix (Verified Live)

| Project Shape | Cold Import + Index | Warm MCP Query Latency | Result |
|---|---:|---:|---|
| **JVM / Gradle Plugin** (Gradle 9.9.4, Kotlin 2.5.0) | ~19s | 57–121ms | Full K2 compiler diagnostics, IntelliJ inspections (`RedundantIf`), quick fixes (`Replace with dot call`), hover with KDoc, definitions, references, workspace symbols. |
| **KMP Library (Android + iOS + SwiftPM cinterop, AGP 9, Kotlin `2.5.20-Beta1`)** | ~68s (39 Gradle tasks) | **26ms** | Both `androidMain` and `iosMain` imported with zero false diagnostics. Hover on `iosMain` resolved a SwiftPM cinterop class property (`private val backend: <BridgeLogger>`). |
| **Multi-module Android + Jetpack Compose App** (135 Gradle tasks, AGP + Compose + DI) | ~39s | <150ms | `MainActivity.kt` imported cleanly with zero false diagnostics and full typed symbol outline (`ComponentActivity`, `JankStats`, `Bundle?`, DI graphs). |
| **Live disk edit + IntelliJ quick-fix application** | ~21s | **43ms** (apply fix), **79ms** (re-check) | Caught `INITIALIZER_TYPE_MISMATCH`, `UNNECESSARY_SAFE_CALL`, and `RedundantIf`; applied `Replace with dot call` directly to disk (`name?.length` → `name.length`); disk edits reflected immediately with zero restart. |

## 2. Critical Protocol Findings Built Into `KotlinLspEngine`

1. **Native `lsp-router` daemonization:**
   `bin/lsp-router --server-launcher <intellij-server> --idle-timeout 20m` automatically manages a per-workspace Unix domain socket, `--multi-client` sharing, isolated `--system-path`, and idle shutdown. Multiple agents (or editors + agents) touching the same repo share one warm `intellij-server` JVM with zero RocksDB index lock collisions.
2. **`intellij/workspaceImportState: FINISHED` fires *before* `Indexing` ends:**
   During live tracing:
   - `+4836ms`: `$/progress` `begin Indexing`
   - `+4840ms`: `$/progress` `end Importing` + `intellij/workspaceImportState: FINISHED`
   - `+5058ms`: `$/progress` `end Indexing`
   Calling `textDocument/diagnostic` while `Indexing` is still active silently returns `{ kind: "full", items: [] }` (IntelliJ dumb mode). `KotlinLspEngine` therefore gates readiness on **both** `importFinished === true` **and** `activeProgressTokens.size === 0` plus a 250ms settle debounce.
3. **macOS APFS case canonicalization (`fs.realpathSync.native`):**
   Node's JS `fs.realpathSync` preserves caller casing (e.g. `/path/to/repo/...`), whereas `fs.realpathSync.native` returns the canonical APFS casing (`/path/to/Repo/...`). Using `fs.realpathSync.native` everywhere ensures `file://` URIs match IntelliJ's VFS and `lsp-router` hashes the same repo to a single daemon regardless of caller path casing.
4. **Pull diagnostics capability:**
   Declaring `workspace.diagnostics.refreshSupport = true` and `textDocument.diagnostic.dynamicRegistration = true` (and responding to `workspace/diagnostic/refresh`) ensures full K2 compiler + IntelliJ inspection diagnostics are returned reliably.
5. **Clean `lsp-router` disconnect:**
   Closing `child.stdin.end()` after LSP `shutdown`/`exit` lets `lsp-router` exit in milliseconds while leaving the shared `intellij-server` daemon warm for `--idle-timeout`.
6. **Conclusion on Phase 4 (`AnalysisApiEngine`):**
   Because `kotlin-lsp` `271.6135.0` handled pure JVM, multi-module Android/Compose, and KMP Android + iOS SwiftPM cinterop (`Kotlin 2.5.20-Beta1`, Gradle `9.9.4`) cleanly out of the box, Phase 4 (`AnalysisApiEngine`) is **not needed right now** and remains an optional fallback behind the pluggable `IntelEngine` interface.
