import { describe, expect, it } from 'vitest';
import {
  ImportWarningCollector,
  extractImportWarnings,
} from '../../src/engine/kotlin-lsp/importWarnings.js';

describe('ImportWarningCollector', () => {
  it('captures partial KMP model-build failures with their immediate exception cause', () => {
    const warnings = extractImportWarnings([
      '> Task :core:prepareKotlinIdeaImport UP-TO-DATE',
      '[LSP Kotlin Multiplatform import] Failed to build the model of :core',
      'java.lang.IllegalArgumentException: generated sources directory missing: /tmp/gen',
      'at Build_gradle$resolve.transform(build.gradle.kts:81)',
      'at org.gradle.internal.execution.ExecuteBuild.run(ExecuteBuild.java:70)',
      'BUILD SUCCESSFUL in 1s',
      'Workspace imported successfully',
    ]);

    expect(warnings).toEqual([
      '[LSP Kotlin Multiplatform import] Failed to build the model of :core — java.lang.IllegalArgumentException: generated sources directory missing: /tmp/gen',
    ]);
  });

  it('captures KGP IDE resolver errors, Gradle build failures, and Maven goal errors', () => {
    const warnings = extractImportWarnings([
      'e: org.jetbrains.kotlin.gradle.plugin.ide.IdeMultiplatformImportImpl failed on :app::app/test',
      'java.lang.IllegalStateException: missing artifact',
      'FAILURE: Build failed with an exception.',
      '* What went wrong:',
      'Execution failed for task :app:resolveIdeDependencies.',
      '> Could not resolve com.example:missing:1.0.0.',
      '\u001b[31m[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.13:compile\u001b[0m',
    ]);

    expect(warnings).toEqual([
      'e: org.jetbrains.kotlin.gradle.plugin.ide.IdeMultiplatformImportImpl failed on :app::app/test — java.lang.IllegalStateException: missing artifact',
      'Build import failed: Could not resolve com.example:missing:1.0.0.',
      '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.13:compile',
    ]);
  });

  it('deduplicates repeated warnings, caps count, and resets cleanly on reload', () => {
    const collector = new ImportWarningCollector();
    for (let i = 0; i < 30; i += 1) {
      collector.pushLine(`[LSP Kotlin Multiplatform import] Failed to build the model of :mod${i}`);
      collector.pushLine('java.lang.RuntimeException: boom');
    }
    expect(collector.warnings()).toHaveLength(20);

    collector.reset();
    expect(collector.warnings()).toEqual([]);

    collector.pushLine('[LSP Kotlin Multiplatform import] Failed to build the model of :only');
    collector.pushLine('BUILD SUCCESSFUL in 2s');
    collector.pushLine('[LSP Kotlin Multiplatform import] Failed to build the model of :only');
    collector.pushLine('BUILD SUCCESSFUL in 2s');
    expect(collector.warnings()).toEqual([
      '[LSP Kotlin Multiplatform import] Failed to build the model of :only',
    ]);
  });

  it('returns no warnings for clean Gradle imports', () => {
    const warnings = extractImportWarnings([
      '> Task :app:prepareKotlinIdeaImport UP-TO-DATE',
      'Deprecated Gradle features were used in this build.',
      'BUILD SUCCESSFUL in 12s',
      'Gradle execution complete',
      '[progress] Indexing',
      'Workspace imported successfully',
    ]);

    expect(warnings).toEqual([]);
  });
});
