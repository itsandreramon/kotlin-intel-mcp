export type CanonicalCliCommand =
  | 'serve'
  | 'help'
  | 'version'
  | 'setup'
  | 'diagnostics'
  | 'hover'
  | 'definition'
  | 'type-definition'
  | 'implementations'
  | 'references'
  | 'symbols'
  | 'actions'
  | 'rename'
  | 'decompile'
  | 'calls'
  | 'status'
  | 'reload';

const COMMAND_ALIASES: Readonly<Record<string, CanonicalCliCommand>> = {
  serve: 'serve',
  '-h': 'help',
  '--help': 'help',
  help: 'help',
  '-v': 'version',
  '--version': 'version',
  setup: 'setup',
  diagnostics: 'diagnostics',
  diag: 'diagnostics',
  hover: 'hover',
  hov: 'hover',
  definition: 'definition',
  def: 'definition',
  'type-definition': 'type-definition',
  tdef: 'type-definition',
  implementations: 'implementations',
  impl: 'implementations',
  references: 'references',
  refs: 'references',
  symbols: 'symbols',
  sym: 'symbols',
  actions: 'actions',
  act: 'actions',
  rename: 'rename',
  ren: 'rename',
  decompile: 'decompile',
  dec: 'decompile',
  calls: 'calls',
  status: 'status',
  st: 'status',
  reload: 'reload',
};

export function resolveCliCommand(raw: string | undefined): CanonicalCliCommand | undefined {
  if (!raw) return 'serve';
  return COMMAND_ALIASES[raw];
}

export function hasAnyFlag(args: readonly string[], flags: readonly string[]): boolean {
  return flags.some((flag) => args.includes(flag));
}

export function readAnyFlag(args: readonly string[], flags: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (flags.includes(token)) {
      return args[index + 1];
    }
  }
  return undefined;
}

export function readAllFlags(args: readonly string[], flags: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (flags.includes(token) && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

export function positionalArgs(
  args: readonly string[],
  flagsWithValue: readonly string[],
): string[] {
  const valueFlags = new Set(flagsWithValue);
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (valueFlags.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    result.push(token);
  }
  return result;
}
