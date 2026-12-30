# AGENTS.md

Rules and conventions for coding agents working in `kotlin-intel-mcp`.

## Architecture

- Keep the broker, MCP server, and CLI completely decoupled from any specific analysis backend via `IntelEngine` (`src/engine/types.ts`).
- Phase 1 backend is `KotlinLspEngine`, wrapping JetBrains' official `kotlin-lsp` (`bin/intellij-server`) through its bundled `bin/lsp-router` so multiple clients share a single warm daemon per workspace.
- Never require Docker, Qodana, or a headless desktop IntelliJ IDE installation.
- Always resolve the **outermost** Gradle/Maven root within a Git repo (never open nested `includeBuild` directories like `gradle/build-logic` as separate roots).
- Synchronize disk edits into LSP (`didOpen` / `didChange`) before every file-scoped query so agent edits on disk are immediately visible.
- Keep all MCP tool inputs and outputs **1-based** for line and column numbers (convert to/from LSP's 0-based coordinates inside the engine layer) and compact for LLM context efficiency.

## Code & Tooling

- TypeScript (Node 26+, ESM with `.js` import extensions under `NodeNext`), `strict: true`, zero `any` in public interfaces.
- Keep dependencies minimal (`@modelcontextprotocol/sdk`, `zod`, and Node built-ins for LSP JSON-RPC transport, process management, and fs watching).
- Write unit tests (Vitest) for workspace resolution, LSP framing, document sync, LRU pool eviction, and output formatting, plus integration tests against fixture Kotlin/KMP projects.

## Git

- Do **not** sign commits or tags in this repository (`commit.gpgsign = false`, `tag.gpgsign = false`).
- Keep commits scoped, compiling (`npm run typecheck && npm run build`), and tested (`npm test`).
