# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately using GitHub Security Advisories on this repository instead of opening a public issue.

## Security Model & Trust Boundaries

`kotlin-intel-mcp` is a local MCP server and CLI that bridges coding agents to JetBrains' official `kotlin-lsp` / `intellij-server` engine over stdio.

### Trust boundary for target Kotlin repositories

- **Gradle / Maven sync executes build scripts**: Importing a Kotlin workspace via `kotlin-lsp` invokes Gradle or Maven on the target repository, identical to opening the project in IntelliJ IDEA or running `./gradlew`. **Only point `kotlin-intel-mcp` at trusted repositories.**
- **Repo-local configuration is restricted**:
  - `.kotlin-intel.json` may only specify a `workspaceRoot` bounded strictly inside the repository's `.git` root. Executable toolchain overrides (`javaHome`, `androidHome`) are ignored from repo-local files.
  - `.sdkmanrc` Java candidates are strictly validated against `[A-Za-z0-9._+-]+` with no path traversal.
  - User environment variables (`ANDROID_HOME`, `ANDROID_SDK_ROOT`) take precedence over `local.properties` `sdk.dir`, and `local.properties` paths pointing inside the repository are refused.

### Runtime defenses

- **Workspace-bounded atomic edits**: `kotlin_rename` (which defaults to `dryRun: true`) and `kotlin_apply_code_action` pre-validate that every modified target is a regular file (never a symlink) strictly inside the canonical workspace root before writing atomically with `O_EXCL` random temp files.
- **Gated server edits**: LSP `workspace/applyEdit` callbacks are rejected unless an explicit `kotlin_apply_code_action` command is actively running.
- **Library-only decompilation**: `kotlin_decompile` allows only library archive URI schemes (`jar:`, `jrt:`, `zip:`, `zipfile:`, `klib:`, `decompiled:`) and rejects `file://` or network URIs.
- **Bounded IPC & cache cleanup**: JSON-RPC frames are capped at 64 MiB; `clear_cache` deletes only verified subdirectories inside JetBrains' `IntelliJServer` or `kotlin-intel-mcp` cache roots.

### Supply-chain defenses

- **Published shrinkwrap lockfile**: `npm-shrinkwrap.json` (`lockfileVersion: 3`) is committed and shipped inside the npm package tarball so `npx -y kotlin-intel-mcp` installs exact SHA-512-verified runtime dependencies from `https://registry.npmjs.org/`.
- **Exact direct pins & no install scripts**: All direct dependencies are exact-pinned, `.npmrc` sets `ignore-scripts=true` and `min-release-age=7`, and CI enforces `npm ci --ignore-scripts`, `npm run verify:lockfile`, and zero-tolerance `npm audit --omit=dev --audit-level=low`.
- **Pinned `kotlin-lsp` binary checksums**: Automatic downloads use a pinned known-good `kotlin-lsp` version verified against embedded per-platform SHA-256 checksums (`crypto.timingSafeEqual`), enforce an HTTPS host allowlist (`download.jetbrains.com`, `download-cdn.jetbrains.com`, `api.github.com`), cap download sizes, and validate archive entries and symlink targets before and after extraction.
- **Hardened CI & OIDC publishing**: GitHub Actions workflows pin actions to full commit SHAs, default to `permissions: {}`, set `persist-credentials: false`, and support tokenless npm Trusted Publishing via OIDC (`id-token: write`).
