import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAllowedRootsList } from '../../src/broker/config.js';
import {
  hasAnyFlag,
  positionalArgs,
  readAllFlags,
  readAnyFlag,
  resolveCliCommand,
} from '../../src/cli/args.js';

describe('CLI argument helpers & aliases', () => {
  it('resolves both full commands and short aliases', () => {
    expect(resolveCliCommand(undefined)).toBe('serve');
    expect(resolveCliCommand('diag')).toBe('diagnostics');
    expect(resolveCliCommand('diagnostics')).toBe('diagnostics');
    expect(resolveCliCommand('hov')).toBe('hover');
    expect(resolveCliCommand('def')).toBe('definition');
    expect(resolveCliCommand('tdef')).toBe('type-definition');
    expect(resolveCliCommand('impl')).toBe('implementations');
    expect(resolveCliCommand('refs')).toBe('references');
    expect(resolveCliCommand('sym')).toBe('symbols');
    expect(resolveCliCommand('act')).toBe('actions');
    expect(resolveCliCommand('ren')).toBe('rename');
    expect(resolveCliCommand('dec')).toBe('decompile');
    expect(resolveCliCommand('st')).toBe('status');
    expect(resolveCliCommand('-h')).toBe('help');
    expect(resolveCliCommand('-v')).toBe('version');
    expect(resolveCliCommand('nonexistent')).toBeUndefined();
  });

  it('supports short and long boolean flags', () => {
    expect(hasAnyFlag(['File.kt', '-j'], ['--json', '-j'])).toBe(true);
    expect(hasAnyFlag(['File.kt', '--json'], ['--json', '-j'])).toBe(true);
    expect(hasAnyFlag(['File.kt', '-a'], ['--apply', '-a'])).toBe(true);
    expect(hasAnyFlag(['File.kt'], ['--apply', '-a'])).toBe(false);
  });

  it('reads short and long value flags and extracts positional args cleanly', () => {
    const args = ['File.kt', '14', '-s', 'MyType', '-j'];
    expect(readAnyFlag(args, ['--symbol', '-s'])).toBe('MyType');
    expect(positionalArgs(args, ['--symbol', '-s'])).toEqual(['File.kt', '14']);

    const actArgs = ['File.kt', '6', '-a', 'Replace with dot call', '-j'];
    expect(readAnyFlag(actArgs, ['--apply', '-a'])).toBe('Replace with dot call');
    expect(positionalArgs(actArgs, ['--apply', '-a'])).toEqual(['File.kt', '6']);

    const renArgs = ['File.kt', '4', 'welcome', '-s', 'greet', '-a'];
    expect(readAnyFlag(renArgs, ['--symbol', '-s'])).toBe('greet');
    expect(hasAnyFlag(renArgs, ['--apply', '-a'])).toBe(true);
    expect(positionalArgs(renArgs, ['--symbol', '-s'])).toEqual(['File.kt', '4', 'welcome']);

    const rootsArgs = [
      '--allowed-roots',
      `/tmp/a${path.delimiter}/tmp/b`,
      '--allowed-roots',
      '/tmp/c',
    ];
    expect(readAllFlags(rootsArgs, ['--allowed-roots'])).toEqual([
      `/tmp/a${path.delimiter}/tmp/b`,
      '/tmp/c',
    ]);
    expect(parseAllowedRootsList(readAllFlags(rootsArgs, ['--allowed-roots']))).toEqual([
      path.resolve('/tmp/a'),
      path.resolve('/tmp/b'),
      path.resolve('/tmp/c'),
    ]);
  });
});
