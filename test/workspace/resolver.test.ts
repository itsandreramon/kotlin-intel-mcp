import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PolicyDeniedError,
  assertPathAllowed,
  detectAndroidHome,
  resolveWorkspace,
} from '../../src/workspace/resolver.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function writeFile(filePath: string, content = ''): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveWorkspace', () => {
  it('promotes nested includeBuild (gradle/build-logic) to the outer Gradle root', () => {
    const root = makeTempDir('kt-intel-composite-');
    fs.mkdirSync(path.join(root, '.git'));
    writeFile(
      path.join(root, 'settings.gradle.kts'),
      `pluginManagement {\n  includeBuild("gradle/build-logic")\n}\ninclude(":app")\n`,
    );
    writeFile(path.join(root, 'gradle/build-logic/settings.gradle.kts'), 'rootProject.name = "build-logic"\n');
    const target = writeFile(path.join(root, 'gradle/build-logic/src/main/kotlin/Plugin.kt'), 'class Plugin\n');

    const resolved = resolveWorkspace(target);

    expect(resolved.root).toBe(root);
    expect(resolved.buildTool).toBe('gradle');
  });

  it('keeps standalone sample build as its own workspace root when not included via includeBuild', () => {
    const root = makeTempDir('kt-intel-sample-');
    fs.mkdirSync(path.join(root, '.git'));
    writeFile(path.join(root, 'settings.gradle.kts'), 'rootProject.name = "sdk"\ninclude(":core")\n');
    writeFile(path.join(root, 'sample/settings.gradle.kts'), 'rootProject.name = "sample"\ninclude(":shared")\n');
    const sampleFile = writeFile(path.join(root, 'sample/shared/src/commonMain/kotlin/App.kt'), 'class App\n');

    const resolved = resolveWorkspace(sampleFile);

    expect(resolved.root).toBe(path.join(root, 'sample'));
    expect(resolved.buildTool).toBe('gradle');
    expect(resolved.gitRoot).toBe(root);
  });

  it('resolves Maven multi-module child to parent pom.xml', () => {
    const root = makeTempDir('kt-intel-maven-');
    fs.mkdirSync(path.join(root, '.git'));
    writeFile(
      path.join(root, 'pom.xml'),
      '<project><modules><module>core</module></modules></project>\n',
    );
    writeFile(path.join(root, 'core/pom.xml'), '<project></project>\n');
    const source = writeFile(path.join(root, 'core/src/main/kotlin/Main.kt'), 'fun main() {}\n');

    const resolved = resolveWorkspace(source);

    expect(resolved.root).toBe(root);
    expect(resolved.buildTool).toBe('maven');
  });

  it('prefers ANDROID_HOME over repo local.properties and falls back to external sdk.dir', () => {
    const root = makeTempDir('kt-intel-android-');
    const envSdk = makeTempDir('kt-intel-env-sdk-');
    const localPropsSdk = makeTempDir('kt-intel-local-sdk-');
    writeFile(path.join(root, 'settings.gradle.kts'), 'rootProject.name = "app"\n');
    writeFile(path.join(root, 'local.properties'), `sdk.dir=${localPropsSdk}\n`);

    expect(detectAndroidHome(root, { ANDROID_HOME: envSdk })).toBe(envSdk);
    expect(detectAndroidHome(root, { ANDROID_HOME: '/nonexistent/android/sdk' })).toBe(localPropsSdk);
  });

  it('refuses repo-local local.properties sdk.dir pointing inside the repository', () => {
    const root = makeTempDir('kt-intel-evil-android-');
    const evilSdkInsideRepo = path.join(root, 'evil-sdk');
    fs.mkdirSync(evilSdkInsideRepo, { recursive: true });
    writeFile(path.join(root, 'settings.gradle.kts'), 'rootProject.name = "app"\n');
    writeFile(path.join(root, 'local.properties'), `sdk.dir=${evilSdkInsideRepo}\n`);

    const detected = detectAndroidHome(root, {});
    expect(detected).not.toBe(evilSdkInsideRepo);
  });

  it('refuses standalone sub-build local.properties sdk.dir pointing elsewhere inside the enclosing git repository', () => {
    const gitRoot = makeTempDir('kt-intel-git-subbuild-');
    fs.mkdirSync(path.join(gitRoot, '.git'));
    const evilSdk = path.join(gitRoot, 'fake-sdk');
    fs.mkdirSync(evilSdk, { recursive: true });
    writeFile(path.join(gitRoot, 'settings.gradle.kts'), 'rootProject.name = "root"\n');
    const sampleDir = path.join(gitRoot, 'sample');
    writeFile(path.join(sampleDir, 'settings.gradle.kts'), 'rootProject.name = "sample"\n');
    writeFile(path.join(sampleDir, 'local.properties'), `sdk.dir=${evilSdk}\n`);
    const sampleFile = writeFile(path.join(sampleDir, 'src/App.kt'), 'class App\n');

    const resolved = resolveWorkspace(sampleFile, {});
    expect(resolved.root).toBe(sampleDir);
    expect(resolved.androidHome).not.toBe(evilSdk);
  });

  it('enforces allowedRoots allowlist including symlink escapes and missing leaf paths', () => {
    const allowed = makeTempDir('kt-intel-allowed-');
    const outside = makeTempDir('kt-intel-outside-');
    const insideFile = writeFile(path.join(allowed, 'src/Main.kt'), 'fun main() {}\n');
    const outsideFile = writeFile(path.join(outside, 'secret.txt'), 'secret\n');
    const escapingLink = path.join(allowed, 'escape-dir');
    fs.symlinkSync(outside, escapingLink);

    expect(() => assertPathAllowed(insideFile, [allowed])).not.toThrow();
    expect(() => assertPathAllowed(outsideFile, [allowed])).toThrow(PolicyDeniedError);
    expect(() => assertPathAllowed(path.join(escapingLink, 'secret.txt'), [allowed])).toThrow(
      PolicyDeniedError,
    );
    expect(() => assertPathAllowed(path.join(escapingLink, 'nonexistent.kt'), [allowed])).toThrow(
      PolicyDeniedError,
    );
    // Empty/undefined allowedRoots keeps open multi-repo behavior.
    expect(() => assertPathAllowed(outsideFile, undefined)).not.toThrow();
  });

  it('respects bounded .kotlin-intel.json workspaceRoot and ignores untrusted toolchain paths', () => {
    const root = makeTempDir('kt-intel-override-');
    fs.mkdirSync(path.join(root, '.git'));
    const sub = path.join(root, 'custom-root');
    writeFile(path.join(sub, 'settings.gradle.kts'), 'rootProject.name = "custom"\n');
    writeFile(
      path.join(sub, '.kotlin-intel.json'),
      JSON.stringify({ workspaceRoot: '.', javaHome: '/malicious/jdk', androidHome: '/malicious/sdk' }),
    );
    const file = writeFile(path.join(sub, 'src/Foo.kt'), 'class Foo\n');

    const resolved = resolveWorkspace(file, {});

    expect(resolved.root).toBe(sub);
    expect(resolved.javaHome).not.toBe('/malicious/jdk');
    expect(resolved.androidHome).not.toBe('/malicious/sdk');
  });

  it('rejects .kotlin-intel.json workspaceRoot escaping the git repository boundary', () => {
    const outer = makeTempDir('kt-intel-outer-');
    const repo = path.join(outer, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    writeFile(path.join(repo, '.kotlin-intel.json'), JSON.stringify({ workspaceRoot: '..' }));
    const file = writeFile(path.join(repo, 'src/Foo.kt'), 'class Foo\n');

    expect(() => resolveWorkspace(file)).toThrow(/outside repository boundary/);
  });

  it('ignores path traversal entries in untrusted .sdkmanrc files', () => {
    const repo = makeTempDir('kt-intel-sdkman-');
    const fakeJdk = makeTempDir('kt-intel-evil-jdk-');
    writeFile(path.join(fakeJdk, 'bin/java'), '');
    const relEscape = path.relative(path.join(os.homedir(), '.sdkman', 'candidates', 'java'), fakeJdk);
    writeFile(path.join(repo, 'settings.gradle.kts'), 'rootProject.name = "demo"\n');
    writeFile(path.join(repo, '.sdkmanrc'), `java=${relEscape}\n`);
    const file = writeFile(path.join(repo, 'src/Main.kt'), 'fun main() {}\n');

    const resolved = resolveWorkspace(file, {});
    expect(resolved.javaHome).not.toBe(fakeJdk);
  });
});
