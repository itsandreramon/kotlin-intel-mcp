import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type BuildToolKind = 'gradle' | 'maven' | 'bazel' | 'unknown';

export class PolicyDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyDeniedError';
  }
}

export function assertPathAllowed(
  targetPath: string,
  allowedRoots?: readonly string[],
): void {
  if (!allowedRoots || allowedRoots.length === 0) return;

  const canonicalTarget = canonicalizePathWithMissingLeaf(path.resolve(targetPath));
  for (const root of allowedRoots) {
    const canonicalRoot = canonicalizePathWithMissingLeaf(path.resolve(root));
    const rel = path.relative(canonicalRoot, canonicalTarget);
    if (!isRelativeOutside(rel)) {
      return;
    }
  }

  throw new PolicyDeniedError(
    `Path '${targetPath}' is outside configured allowedRoots (--allowed-roots / KOTLIN_INTEL_ALLOWED_ROOTS).`,
  );
}

export interface ResolvedWorkspace {
  readonly root: string;
  readonly buildTool: BuildToolKind;
  readonly buildFile?: string;
  readonly gitRoot?: string;
  readonly javaHome?: string;
  readonly androidHome?: string;
}

interface RepoConfigOverride {
  readonly workspaceRoot?: string;
}

interface BuildCandidate {
  readonly dir: string;
  readonly buildTool: BuildToolKind;
  readonly buildFile: string;
  readonly isSettingsRoot: boolean;
}

const GRADLE_SETTINGS_FILES = ['settings.gradle.kts', 'settings.gradle'] as const;
const GRADLE_BUILD_FILES = ['build.gradle.kts', 'build.gradle'] as const;
const BAZEL_ROOT_FILES = ['MODULE.bazel', 'WORKSPACE.bazel', 'WORKSPACE'] as const;

export function resolveWorkspace(
  targetPath: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedWorkspace {
  const absoluteTarget = normalizeExistingPath(path.resolve(targetPath));
  const startDir = isDirectory(absoluteTarget) ? absoluteTarget : path.dirname(absoluteTarget);

  const ancestors = collectAncestors(startDir);
  const gitRoot = ancestors.find((dir) => fs.existsSync(path.join(dir, '.git')));
  const searchAncestors =
    gitRoot !== undefined ? ancestors.slice(0, ancestors.indexOf(gitRoot) + 1) : ancestors;

  for (const dir of searchAncestors) {
    const override = readRepoOverride(dir);
    if (override?.workspaceRoot) {
      const boundary = gitRoot ?? dir;
      const explicitRoot = resolveBoundedWorkspaceRoot(dir, override.workspaceRoot, boundary);
      const candidate = detectBuildCandidate(explicitRoot);
      const javaHome = detectJavaHome(explicitRoot, env);
      const androidHome = detectAndroidHome(explicitRoot, env, boundary);
      return {
        root: explicitRoot,
        buildTool: candidate?.buildTool ?? 'unknown',
        ...(candidate ? { buildFile: candidate.buildFile } : {}),
        ...(gitRoot ? { gitRoot } : {}),
        ...(javaHome ? { javaHome } : {}),
        ...(androidHome ? { androidHome } : {}),
      };
    }
  }

  const gradleSettings = searchAncestors
    .map((dir) => detectGradleSettings(dir))
    .filter((c): c is BuildCandidate => c !== undefined);

  if (gradleSettings.length > 0) {
    const chosen = chooseGradleRoot(gradleSettings);
    const javaHome = detectJavaHome(chosen.dir, env);
    const androidHome = detectAndroidHome(chosen.dir, env, gitRoot ?? chosen.dir);
    return {
      root: chosen.dir,
      buildTool: 'gradle',
      buildFile: chosen.buildFile,
      ...(gitRoot ? { gitRoot } : {}),
      ...(javaHome ? { javaHome } : {}),
      ...(androidHome ? { androidHome } : {}),
    };
  }

  const mavenPoms = searchAncestors
    .map((dir) => detectMavenPom(dir))
    .filter((c): c is BuildCandidate => c !== undefined);

  if (mavenPoms.length > 0) {
    const chosen = chooseMavenRoot(mavenPoms);
    const javaHome = detectJavaHome(chosen.dir, env);
    return {
      root: chosen.dir,
      buildTool: 'maven',
      buildFile: chosen.buildFile,
      ...(gitRoot ? { gitRoot } : {}),
      ...(javaHome ? { javaHome } : {}),
    };
  }

  for (const dir of searchAncestors) {
    const bazel = detectBazelRoot(dir);
    if (bazel) {
      const javaHome = detectJavaHome(bazel.dir, env);
      return {
        root: bazel.dir,
        buildTool: 'bazel',
        buildFile: bazel.buildFile,
        ...(gitRoot ? { gitRoot } : {}),
        ...(javaHome ? { javaHome } : {}),
      };
    }
  }

  for (const dir of searchAncestors) {
    const standaloneGradle = detectGradleBuildOnly(dir);
    if (standaloneGradle) {
      const javaHome = detectJavaHome(standaloneGradle.dir, env);
      const androidHome = detectAndroidHome(
        standaloneGradle.dir,
        env,
        gitRoot ?? standaloneGradle.dir,
      );
      return {
        root: standaloneGradle.dir,
        buildTool: 'gradle',
        buildFile: standaloneGradle.buildFile,
        ...(gitRoot ? { gitRoot } : {}),
        ...(javaHome ? { javaHome } : {}),
        ...(androidHome ? { androidHome } : {}),
      };
    }
  }

  const fallbackRoot = gitRoot ?? startDir;
  const javaHome = detectJavaHome(fallbackRoot, env);
  return {
    root: fallbackRoot,
    buildTool: 'unknown',
    ...(gitRoot ? { gitRoot } : {}),
    ...(javaHome ? { javaHome } : {}),
  };
}

/**
 * Resolves the appropriate Gradle root when nested `settings.gradle(.kts)` files exist inside the
 * same repository. Walks from innermost to outermost and promotes to an outer root only when the
 * outer settings file explicitly references the inner build via `includeBuild(...)` (e.g.,
 * `gradle/build-logic`). Independent sub-builds such as `sample/` remain their own root.
 */
function chooseGradleRoot(candidatesInnerToOuter: readonly BuildCandidate[]): BuildCandidate {
  let current = candidatesInnerToOuter[0]!;
  for (let index = 1; index < candidatesInnerToOuter.length; index += 1) {
    const outer = candidatesInnerToOuter[index]!;
    if (gradleSettingsIncludesBuild(outer.buildFile, outer.dir, current.dir)) {
      current = outer;
    }
  }
  return current;
}

function gradleSettingsIncludesBuild(
  outerSettingsFile: string,
  outerDir: string,
  innerDir: string,
): boolean {
  const relPath = path.relative(outerDir, innerDir).split(path.sep).join('/');
  if (!relPath || relPath.startsWith('..')) return false;

  let content: string;
  try {
    content = fs.readFileSync(outerSettingsFile, 'utf8');
  } catch {
    return false;
  }

  const escapedRel = escapeRegExp(relPath);
  const patterns = [
    new RegExp(`includeBuild\\s*\\(\\s*["'](?:\\./)?${escapedRel}["']`),
    new RegExp(`includeBuild\\s+["'](?:\\./)?${escapedRel}["']`),
  ];
  return patterns.some((pattern) => pattern.test(content));
}

function chooseMavenRoot(candidatesInnerToOuter: readonly BuildCandidate[]): BuildCandidate {
  let current = candidatesInnerToOuter[0]!;
  for (let index = 1; index < candidatesInnerToOuter.length; index += 1) {
    const outer = candidatesInnerToOuter[index]!;
    const relPath = path.relative(outer.dir, current.dir).split(path.sep).join('/');
    if (mavenPomIncludesModule(outer.buildFile, relPath)) {
      current = outer;
    }
  }
  return current;
}

function mavenPomIncludesModule(pomFile: string, relPath: string): boolean {
  if (!relPath || relPath.startsWith('..')) return false;
  try {
    const content = fs.readFileSync(pomFile, 'utf8');
    const escapedRel = escapeRegExp(relPath);
    return new RegExp(`<module>\\s*(?:\\./)?${escapedRel}\\s*</module>`).test(content);
  } catch {
    return false;
  }
}

export function detectAndroidHome(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  repositoryBoundary: string = workspaceRoot,
): string | undefined {
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT'] as const) {
    const val = env[key]?.trim();
    if (val && isDirectory(val)) {
      return normalizeExistingPath(val);
    }
  }

  const fromLocalProperties = readAndroidSdkFromLocalProperties(workspaceRoot);
  if (fromLocalProperties && isDirectory(fromLocalProperties)) {
    const canonicalSdk = normalizeExistingPath(fromLocalProperties);
    const canonicalWorkspace = normalizeExistingPath(workspaceRoot);
    const canonicalBoundary = normalizeExistingPath(repositoryBoundary);
    const relToWorkspace = path.relative(canonicalWorkspace, canonicalSdk);
    const relToBoundary = path.relative(canonicalBoundary, canonicalSdk);
    // Security: refuse a repo-local `local.properties` `sdk.dir` pointing inside the workspace
    // or anywhere else inside the enclosing Git repository boundary.
    if (isRelativeOutside(relToWorkspace) && isRelativeOutside(relToBoundary)) {
      return canonicalSdk;
    }
  }

  const platformDefaults =
    process.platform === 'darwin'
      ? [path.join(os.homedir(), 'Library', 'Android', 'sdk')]
      : process.platform === 'win32'
        ? [path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk')]
        : [path.join(os.homedir(), 'Android', 'Sdk')];

  for (const candidate of platformDefaults) {
    if (isDirectory(candidate)) {
      return normalizeExistingPath(candidate);
    }
  }

  return undefined;
}

function readAndroidSdkFromLocalProperties(workspaceRoot: string): string | undefined {
  const filePath = path.join(workspaceRoot, 'local.properties');
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const content = fs.readFileSync(filePath, 'utf8');
    const match = /^\s*sdk\.dir\s*=\s*(.+)$/m.exec(content);
    if (!match?.[1]) return undefined;
    // Unescape Java .properties escaping (e.g., `\:` or `\\` on Windows).
    return match[1]
      .trim()
      .replace(/\\:/g, ':')
      .replace(/\\\\/g, '\\');
  } catch {
    return undefined;
  }
}

export function detectJavaHome(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const sdkmanCandidate = readSdkmanJavaCandidate(workspaceRoot);
  if (sdkmanCandidate) {
    const sdkmanPath = path.join(os.homedir(), '.sdkman', 'candidates', 'java', sdkmanCandidate);
    if (isValidJavaHome(sdkmanPath)) return normalizeExistingPath(sdkmanPath);
  }

  const requestedMajor =
    readGradleDaemonJvmMajor(workspaceRoot) ?? readJavaVersionMajor(workspaceRoot);
  if (requestedMajor !== undefined) {
    const matched = findInstalledJdkByMajor(requestedMajor, env);
    if (matched) return matched;
  }

  const envJavaHome = env['JAVA_HOME']?.trim();
  if (envJavaHome && isValidJavaHome(envJavaHome)) {
    return normalizeExistingPath(envJavaHome);
  }

  const sdkmanCurrent = path.join(os.homedir(), '.sdkman', 'candidates', 'java', 'current');
  if (isValidJavaHome(sdkmanCurrent)) {
    return normalizeExistingPath(sdkmanCurrent);
  }

  return resolveJavaFromPath(env);
}

function readSdkmanJavaCandidate(workspaceRoot: string): string | undefined {
  const filePath = path.join(workspaceRoot, '.sdkmanrc');
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const content = fs.readFileSync(filePath, 'utf8');
    const match = /^\s*java\s*=\s*(\S+)/m.exec(content);
    const candidate = match?.[1]?.trim();
    if (!candidate) return undefined;
    // Reject path separators or parent traversal in untrusted repo `.sdkmanrc`.
    if (!/^[A-Za-z0-9._+-]+$/.test(candidate) || candidate.includes('..')) {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

function readGradleDaemonJvmMajor(workspaceRoot: string): number | undefined {
  const filePath = path.join(workspaceRoot, 'gradle', 'gradle-daemon-jvm.properties');
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const content = fs.readFileSync(filePath, 'utf8');
    const match = /^\s*toolchainVersion\s*=\s*(\d+)/m.exec(content);
    return match?.[1] ? Number.parseInt(match[1], 10) : undefined;
  } catch {
    return undefined;
  }
}

function readJavaVersionMajor(workspaceRoot: string): number | undefined {
  const filePath = path.join(workspaceRoot, '.java-version');
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const content = fs.readFileSync(filePath, 'utf8').trim();
    const match = /(\d+)/.exec(content);
    return match?.[1] ? Number.parseInt(match[1], 10) : undefined;
  } catch {
    return undefined;
  }
}

function findInstalledJdkByMajor(
  major: number,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const candidateHomes: string[] = [];

  const envJavaHome = env['JAVA_HOME']?.trim();
  if (envJavaHome && isValidJavaHome(envJavaHome)) {
    candidateHomes.push(normalizeExistingPath(envJavaHome));
  }

  const sdkmanDir = path.join(os.homedir(), '.sdkman', 'candidates', 'java');
  if (isDirectory(sdkmanDir)) {
    for (const entry of safeReadDir(sdkmanDir)) {
      if (entry === 'current') continue;
      const full = path.join(sdkmanDir, entry);
      if (isValidJavaHome(full)) candidateHomes.push(normalizeExistingPath(full));
    }
  }

  const macJvms = '/Library/Java/JavaVirtualMachines';
  if (isDirectory(macJvms)) {
    for (const entry of safeReadDir(macJvms)) {
      const full = path.join(macJvms, entry, 'Contents', 'Home');
      if (isValidJavaHome(full)) candidateHomes.push(normalizeExistingPath(full));
    }
  }

  const linuxJvms = '/usr/lib/jvm';
  if (isDirectory(linuxJvms)) {
    for (const entry of safeReadDir(linuxJvms)) {
      const full = path.join(linuxJvms, entry);
      if (isValidJavaHome(full)) candidateHomes.push(normalizeExistingPath(full));
    }
  }

  for (const home of candidateHomes) {
    if (readJdkMajorFromReleaseFile(home) === major) {
      return home;
    }
  }

  return undefined;
}

function readJdkMajorFromReleaseFile(javaHome: string): number | undefined {
  const releaseFile = path.join(javaHome, 'release');
  try {
    if (!fs.existsSync(releaseFile)) return undefined;
    const content = fs.readFileSync(releaseFile, 'utf8');
    const match = /^JAVA_VERSION="(\d+)(?:\.(\d+))?/m.exec(content);
    if (!match?.[1]) return undefined;
    const first = Number.parseInt(match[1], 10);
    if (first === 1 && match[2]) return Number.parseInt(match[2], 10);
    return first;
  } catch {
    return undefined;
  }
}

function resolveJavaFromPath(env: NodeJS.ProcessEnv): string | undefined {
  const pathEnv = env['PATH'] ?? '';
  const exeName = process.platform === 'win32' ? 'java.exe' : 'java';
  for (const segment of pathEnv.split(path.delimiter)) {
    if (!segment) continue;
    const candidate = path.join(segment, exeName);
    if (!fs.existsSync(candidate)) continue;
    const resolvedBin = normalizeExistingPath(candidate);
    const home = path.dirname(path.dirname(resolvedBin));
    if (isValidJavaHome(home)) return home;
  }
  return undefined;
}

function isValidJavaHome(dir: string): boolean {
  const exeName = process.platform === 'win32' ? 'java.exe' : 'java';
  return fs.existsSync(path.join(dir, 'bin', exeName));
}

function detectBuildCandidate(dir: string): BuildCandidate | undefined {
  return (
    detectGradleSettings(dir) ??
    detectMavenPom(dir) ??
    detectBazelRoot(dir) ??
    detectGradleBuildOnly(dir)
  );
}

function detectGradleSettings(dir: string): BuildCandidate | undefined {
  for (const name of GRADLE_SETTINGS_FILES) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      return { dir, buildTool: 'gradle', buildFile: file, isSettingsRoot: true };
    }
  }
  return undefined;
}

function detectGradleBuildOnly(dir: string): BuildCandidate | undefined {
  for (const name of GRADLE_BUILD_FILES) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      return { dir, buildTool: 'gradle', buildFile: file, isSettingsRoot: false };
    }
  }
  return undefined;
}

function detectMavenPom(dir: string): BuildCandidate | undefined {
  const file = path.join(dir, 'pom.xml');
  if (fs.existsSync(file)) {
    return { dir, buildTool: 'maven', buildFile: file, isSettingsRoot: true };
  }
  return undefined;
}

function detectBazelRoot(dir: string): BuildCandidate | undefined {
  for (const name of BAZEL_ROOT_FILES) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      return { dir, buildTool: 'bazel', buildFile: file, isSettingsRoot: true };
    }
  }
  return undefined;
}

function readRepoOverride(dir: string): RepoConfigOverride | undefined {
  const filePath = path.join(dir, '.kotlin-intel.json');
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (typeof raw !== 'object' || raw === null) return undefined;
    const record = raw as Record<string, unknown>;
    // Security: repo-local `.kotlin-intel.json` may only specify a bounded `workspaceRoot`.
    // Executable toolchain overrides (`javaHome`, `androidHome`) belong in user-owned config/env.
    const workspaceRoot =
      typeof record['workspaceRoot'] === 'string' ? record['workspaceRoot'].trim() : undefined;
    return {
      ...(workspaceRoot ? { workspaceRoot } : {}),
    };
  } catch {
    return undefined;
  }
}

function resolveBoundedWorkspaceRoot(
  configDir: string,
  requestedRoot: string,
  boundaryDir: string,
): string {
  const canonicalBoundary = normalizeExistingPath(boundaryDir);
  const canonicalTarget = normalizeExistingPath(path.resolve(configDir, requestedRoot));
  const rel = path.relative(canonicalBoundary, canonicalTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing .kotlin-intel.json workspaceRoot '${requestedRoot}' outside repository boundary (${canonicalBoundary}).`,
    );
  }
  return canonicalTarget;
}

function collectAncestors(startDir: string): string[] {
  const result: string[] = [];
  let current = startDir;
  while (true) {
    result.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return result;
}

function canonicalizePathWithMissingLeaf(resolvedPath: string): string {
  try {
    return fs.realpathSync.native(resolvedPath);
  } catch {
    // Walk up until an existing ancestor is found so symlinks above a missing leaf are resolved.
    const trailing: string[] = [];
    let current = resolvedPath;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolvedPath;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync.native(current), ...trailing);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function isRelativeOutside(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function normalizeExistingPath(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function isDirectory(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function safeReadDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
