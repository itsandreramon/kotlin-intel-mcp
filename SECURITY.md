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
  - User environment variables (`ANDROID_HOME`, `ANDROID_SDK_ROOT`) take precedence over `local.properties` `sdk.dir`, and `local.properties` paths pointing inside the workspace or enclosing Git repository are refused.

### Runtime defenses

- **Workspace-bounded atomic edits**: `kotlin_rename` (which defaults to `dryRun: true`) and `kotlin_apply_code_action` pre-validate that every modified target is strictly inside the canonical workspace root and is a regular file (never a symlink) before writing atomically with `O_EXCL` random temp files.
- **Optional workspace allowlist (`--allowed-roots`)**: Pass `--allowed-roots <dirs>` (repeatable or `PATH`-delimited), set `KOTLIN_INTEL_ALLOWED_ROOTS`, or configure `allowedRoots` in `~/.config/kotlin-intel-mcp/config.json` to strictly confine all file reads, symbol resolution, and workspace launches to approved directories (canonicalized against symlink escapes).
- **Optional read-only mode**: Run `kti serve --read-only` (or set `KOTLIN_INTEL_READ_ONLY=true`) to disable `kotlin_apply_code_action`, non-dry-run `kotlin_rename`, and `clear_cache` while keeping all read-only analysis and rename dry-run previews active.
- **Optional append-only audit logging**: Pass `--audit-log <path>` (or set `KOTLIN_INTEL_AUDIT_LOG=<path>`) to record structured JSONL tool invocation metadata (UTC timestamp, tool, category, targets, allow/deny/error outcome, duration) with `0600` file permissions — without logging file contents or secrets.
- **Gated server edits**: LSP `workspace/applyEdit` callbacks are rejected unless an explicit `kotlin_apply_code_action` command is actively running.
- **Library-only decompilation**: `kotlin_decompile` allows only library archive URI schemes (`jar:`, `jrt:`, `zip:`, `zipfile:`, `klib:`, `decompiled:`) and rejects `file://` or network URIs.
- **Bounded IPC, file reads & cache cleanup**: JSON-RPC frames are capped at 64 MiB, source file reads are bounded to regular files ≤ 16 MiB (line previews ≤ 5 MiB), `kotlin_diagnostics` caps batches at 100 paths, archive extraction enforces subprocess timeouts and buffer limits, and `clear_cache` deletes only verified cache subdirectories (never managed `kotlin-lsp` binaries).

### Air-gapped / offline operation

For environments that forbid runtime downloads from third-party hosts:

```bash
export KOTLIN_INTEL_AUTO_DOWNLOAD=false
export KOTLIN_INTEL_OFFLINE=true
export KOTLIN_INTEL_LSP_PATH=/path/to/preinstalled/bin/intellij-server
```

### Supply-chain defenses

- **Published shrinkwrap lockfile**: `npm-shrinkwrap.json` (`lockfileVersion: 3`) is committed and shipped inside the npm package tarball so `npx -y kotlin-intel-mcp` installs exact SHA-512-verified runtime dependencies from `https://registry.npmjs.org/`.
- **Exact direct pins & no install scripts**: All direct dependencies are exact-pinned, `.npmrc` sets `ignore-scripts=true` and `min-release-age=7`, and CI enforces `npm ci --ignore-scripts`, `npm run verify:lockfile`, `npm audit signatures`, OSV malicious-package/vulnerability checks (`npm run verify:osv`), and zero-tolerance `npm audit --omit=dev --audit-level=low`.
- **CycloneDX SBOM & SLSA provenance**: Every release is published via tokenless GitHub Actions OIDC Trusted Publishing behind a maintainer-approved `npm` GitHub Environment (restricted to `main`), with signed SLSA v1 provenance attestations and a CycloneDX runtime SBOM (`sbom.cdx.json`) attached to an immutable GitHub Release.
- **Pinned `kotlin-lsp` binary checksums**: Automatic downloads use a pinned known-good `kotlin-lsp` version verified against embedded per-platform SHA-256 checksums (`crypto.timingSafeEqual`), enforce an HTTPS host allowlist (`download.jetbrains.com`, `download-cdn.jetbrains.com`, `api.github.com`), cap download sizes, and validate normalized archive entries, symlinks, and special files before and after extraction.
- **Hardened CI & repository controls**: GitHub Actions workflows pin actions to full commit SHAs, allow only GitHub-owned actions, require maintainer approval for all external fork PR workflows, default to `permissions: {}`, set `persist-credentials: false`, and enforce CI + CodeQL checks, secret scanning + push protection, immutable GitHub Releases, and immutable `v*` release tags on protected `main`.
