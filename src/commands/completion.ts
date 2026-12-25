import { Command, type Option } from 'commander';
import { VALID_NETWORK_NAMES } from '../network.js';
import { redactSecrets } from '../security/redact.js';
import { errorSafe } from '../utils/logger.js';

export type CompletionShell = 'bash' | 'zsh' | 'fish' | 'powershell';

export const SUPPORTED_SHELLS: readonly CompletionShell[] = [
  'bash',
  'zsh',
  'fish',
  'powershell',
] as const;

export const SHELL_ALIASES: Record<string, CompletionShell> = {
  bash: 'bash',
  zsh: 'zsh',
  fish: 'fish',
  powershell: 'powershell',
  pwsh: 'powershell',
  ps: 'powershell',
};

export interface CompletionOptionInfo {
  flags: string;
  short?: string;
  long?: string;
  description: string;
  takesValue: boolean;
  choices?: string[];
}

export interface CompletionCommandInfo {
  name: string;
  path: string;
  description: string;
  aliases: string[];
  options: CompletionOptionInfo[];
  subcommands: CompletionCommandInfo[];
}

export const INSTALL_INSTRUCTIONS: Record<CompletionShell, string> = {
  bash: [
    '# Bash completion',
    'loom completion bash > ~/.local/share/bash-completion/completions/loom',
    '# Or for the current session only:',
    'source <(loom completion bash)',
  ].join('\n'),
  zsh: [
    '# Zsh completion',
    'mkdir -p ~/.zsh/completions',
    'loom completion zsh > ~/.zsh/completions/_loom',
    '# Ensure ~/.zsh/completions is on $fpath, then run: compinit',
  ].join('\n'),
  fish: ['# Fish completion', 'loom completion fish > ~/.config/fish/completions/loom.fish'].join(
    '\n',
  ),
  powershell: [
    '# PowerShell completion',
    'loom completion powershell | Out-File -Encoding utf8 $HOME\\loom-completion.ps1',
    '. $HOME\\loom-completion.ps1',
  ].join('\n'),
};

export function getInstallHelp(shell?: string): string {
  if (shell !== undefined && shell.trim().length > 0) {
    const normalized = validateShell(shell);
    return INSTALL_INSTRUCTIONS[normalized];
  }
  return SUPPORTED_SHELLS.map((name) => INSTALL_INSTRUCTIONS[name]).join('\n\n');
}

export function validateShell(rawShell: string): CompletionShell {
  const normalized = rawShell.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new Error(`Shell is required. Supported shells: ${SUPPORTED_SHELLS.join(', ')}.`);
  }
  const resolved = SHELL_ALIASES[normalized];
  if (!resolved) {
    throw new Error(
      `Unsupported shell "${rawShell}". Supported shells: ${SUPPORTED_SHELLS.join(', ')}.`,
    );
  }
  return resolved;
}

function isHiddenCommand(command: Command): boolean {
  return Boolean((command as unknown as { _hidden?: boolean })._hidden);
}

function optionTakesValue(option: Option): boolean {
  return /[<[]/.test(option.flags);
}

function extractCompletionOption(option: Option): CompletionOptionInfo {
  return {
    flags: option.flags,
    short: option.short,
    long: option.long,
    description: option.description,
    takesValue: optionTakesValue(option),
    choices: option.argChoices ? [...option.argChoices] : undefined,
  };
}

function syntheticHelpOption(_command: Command): CompletionOptionInfo {
  return {
    flags: '-h, --help',
    short: '-h',
    long: '--help',
    description: 'display help for command',
    takesValue: false,
  };
}

function syntheticVersionOption(command: Command): CompletionOptionInfo | undefined {
  if (!command.version()) return undefined;
  return {
    flags: '-V, --version',
    short: '-V',
    long: '--version',
    description: 'output the version number',
    takesValue: false,
  };
}

/**
 * Introspect a live Commander command tree into a serializable completion model.
 */
export function collectCompletionTree(command: Command, parentPath = ''): CompletionCommandInfo {
  const name = command.name();
  const path = parentPath ? `${parentPath} ${name}` : name;
  const GLOBAL_OPTION_FLAGS = new Set([
    '--quiet',
    '--verbose',
    '--debug',
    '--no-color',
    '--timeout',
    '--retries',
    '--header',
  ]);
  const ownOptions = command.options.filter((opt) => !opt.hidden);
  const inheritedOptions: Option[] = [];
  let parent = command.parent;
  while (parent) {
    for (const opt of parent.options) {
      const key = opt.long ?? opt.flags;
      if (
        !opt.hidden &&
        GLOBAL_OPTION_FLAGS.has(key) &&
        !ownOptions.some((existing) => existing.flags === opt.flags) &&
        !inheritedOptions.some((existing) => existing.flags === opt.flags)
      ) {
        inheritedOptions.push(opt);
      }
    }
    parent = parent.parent;
  }
  const options: CompletionOptionInfo[] = [
    syntheticHelpOption(command),
    ...(syntheticVersionOption(command) ? [syntheticVersionOption(command)!] : []),
    ...ownOptions.map(extractCompletionOption),
    ...inheritedOptions.map(extractCompletionOption),
  ];

  return {
    name,
    path,
    description: command.description(),
    aliases: [...command.aliases()],
    options,
    subcommands: command.commands
      .filter((sub) => !isHiddenCommand(sub))
      .map((sub) => collectCompletionTree(sub, path)),
  };
}

interface CommandEntry {
  info: CompletionCommandInfo;
  /** Path excluding the root program name, e.g. "account create". */
  path: string;
}

function flattenCommands(root: CompletionCommandInfo): CommandEntry[] {
  const entries: CommandEntry[] = [];
  const walk = (node: CompletionCommandInfo, relativePath: string): void => {
    entries.push({ info: node, path: relativePath });
    for (const sub of node.subcommands) {
      const nextPath = relativePath ? `${relativePath} ${sub.name}` : sub.name;
      walk(sub, nextPath);
    }
  };
  entries.push({ info: root, path: '' });
  for (const sub of root.subcommands) {
    walk(sub, sub.name);
  }
  return entries;
}

function allOptionTokens(info: CompletionCommandInfo): string[] {
  const tokens: string[] = [];
  for (const opt of info.options) {
    if (opt.short) tokens.push(opt.short);
    if (opt.long) tokens.push(opt.long);
  }
  return [...new Set(tokens)];
}

function allWordTokens(entry: CommandEntry): string[] {
  const tokens = [...entry.info.subcommands.map((sub) => sub.name), ...allOptionTokens(entry.info)];
  return [...new Set(tokens)];
}

function optionValueWho(opt: CompletionOptionInfo): string | undefined {
  if (!opt.takesValue) return undefined;
  if (opt.long === '--network' || opt.short === '-n') return 'network';
  return undefined;
}

function dashToUnderscoreShell(token: string): string {
  return token.replace(/[^A-Za-z0-9_]/g, '_');
}

function escapeBashWordCapability(text: string): string {
  return text.replace(/[\\"$`]/g, '\\$&');
}

function escapeSingleQuoted(text: string): string {
  return text.replace(/'/g, "'\\''");
}

function escapeFishDescription(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/'/g, "\\'");
}

function escapePsSingle(text: string): string {
  return text.replace(/'/g, "''");
}

function bashNetworksList(): string {
  return VALID_NETWORK_NAMES.join(' ');
}

function generateBash(root: CompletionCommandInfo): string {
  const entries = flattenCommands(root);
  const lines: string[] = [];
  lines.push('# bash completion for loom');
  lines.push('_loom_networks() {');
  lines.push(`  printf '%s\\n' ${bashNetworksList()}`);
  lines.push('}');
  lines.push('_loom_config_keys() {');
  lines.push('  if command -v loom >/dev/null 2>&1; then');
  lines.push("    loom config list 2>/dev/null | sed -n 's/[[:space:]]*=.*//p'");
  lines.push('  fi');
  lines.push('}');
  lines.push('_loom_completion() {');
  lines.push('  local cur prev path word');
  lines.push('  cur="${COMP_WORDS[COMP_CWORD]}"');
  lines.push('  prev="${COMP_WORDS[COMP_CWORD-1]}"');
  lines.push('  path=""');
  lines.push('  local i');
  lines.push('  for ((i=1; i<COMP_CWORD; i++)); do');
  lines.push('    word="${COMP_WORDS[i]}"');
  lines.push('    [[ "$word" == -* ]] && continue');
  lines.push('    path="${path:+$path }$word"');
  lines.push('  done');
  lines.push('  case "$prev" in');
  lines.push('    --network|-n)');
  lines.push('      COMPREPLY=( $(compgen -W "$(_loom_networks)" -- "$cur") )');
  lines.push('      return 0');
  lines.push('      ;;');
  lines.push('  esac');
  lines.push('  if [[ "$path" == "config set" && "$prev" == "network" ]]; then');
  lines.push('    COMPREPLY=( $(compgen -W "$(_loom_networks)" -- "$cur") )');
  lines.push('    return 0');
  lines.push('  fi');
  lines.push('  case "$path" in');
  for (const entry of entries) {
    const key = entry.path ? `"${escapeBashWordCapability(entry.path)}"` : '""';
    lines.push(`    ${key})`);
    if (entry.path === 'config get' || entry.path === 'config unset') {
      lines.push('      COMPREPLY=( $(compgen -W "$(_loom_config_keys)" -- "$cur") )');
    } else {
      const words = allWordTokens(entry);
      if (entry.path === 'config set') {
        words.unshift('network');
      }
      lines.push(
        `      COMPREPLY=( $(compgen -W "${escapeBashWordCapability(words.join(' '))}" -- "$cur") )`,
      );
    }
    lines.push('      return 0');
    lines.push('      ;;');
  }
  lines.push('  esac');
  lines.push('  COMPREPLY=()');
  lines.push('}');
  lines.push('complete -F _loom_completion loom');
  lines.push('');
  return lines.join('\n');
}

function zshOptionSpecs(info: CompletionCommandInfo): string[] {
  const specs: string[] = [];
  for (const opt of info.options) {
    const flag = opt.long ?? opt.short;
    if (!flag) continue;
    const desc = escapeSingleQuoted(opt.description || 'option');
    const valueKind = optionValueWho(opt);
    if (opt.takesValue) {
      if (valueKind === 'network') {
        specs.push(`'${flag}[${desc}]:network:_loom_networks'`);
      } else if (opt.choices && opt.choices.length > 0) {
        specs.push(`'${flag}[${desc}]:value:(${opt.choices.join(' ')})'`);
      } else {
        specs.push(`'${flag}[${desc}]:value:_files'`);
      }
    } else {
      specs.push(`'${flag}[${desc}]'`);
    }
    if (opt.short && opt.short !== flag) {
      const shortDesc = escapeSingleQuoted(opt.description || 'option');
      if (opt.takesValue) {
        if (valueKind === 'network') {
          specs.push(`'${opt.short}[${shortDesc}]:network:_loom_networks'`);
        } else {
          specs.push(`'${opt.short}[${shortDesc}]:value:_files'`);
        }
      } else {
        specs.push(`'${opt.short}[${shortDesc}]'`);
      }
    }
  }
  return specs;
}

function zshArgumentsCall(info: CompletionCommandInfo, indent: string): string[] {
  const specs = zshOptionSpecs(info);
  if (specs.length === 0) return [`${indent}_arguments`];
  const lines = [`${indent}_arguments -C \\`];
  specs.forEach((spec, index) => {
    const suffix = index === specs.length - 1 ? '' : ' \\';
    lines.push(`${indent}  ${spec}${suffix}`);
  });
  return lines;
}

function renderZshBranch(
  entry: CommandEntry,
  wordIndex: number,
  depth: number,
  lines: string[],
): void {
  const indent = '  '.repeat(depth);
  const info = entry.info;
  const subcommands = info.subcommands;
  const wordRef = `\${words[${wordIndex}]}`;

  if (subcommands.length === 0) {
    if (entry.path === 'config get' || entry.path === 'config unset') {
      lines.push(`${indent}_arguments -C \\`);
      lines.push(`${indent}  '--help[display help]:' \\`);
      lines.push(`${indent}  '*:config key:_loom_config_keys'`);
      return;
    }
    if (entry.path === 'config set') {
      lines.push(`${indent}if [[ "${wordRef}" == "network" ]]; then`);
      lines.push(`${indent}  _loom_networks`);
      lines.push(`${indent}else`);
      lines.push(`${indent}  _arguments -C \\`);
      lines.push(`${indent}    '--help[display help]:'`);
      lines.push(`${indent}fi`);
      return;
    }
    const call = zshArgumentsCall(info, indent);
    lines.push(...call);
    return;
  }

  lines.push(`${indent}local -a subcommands_${dashToUnderscoreShell(entry.path)}`);
  const names = subcommands
    .map(
      (sub) =>
        `'${escapeSingleQuoted(sub.name)}:${escapeSingleQuoted(sub.description || 'subcommand')}'`,
    )
    .join(' ');
  lines.push(`${indent}subcommands_${dashToUnderscoreShell(entry.path)}=(${names})`);
  lines.push(`${indent}if [[ "${wordRef}" == -* || -z "${wordRef}" ]]; then`);
  const ownSpecs = zshOptionSpecs(info);
  if (ownSpecs.length > 0) {
    lines.push(`${indent}  _arguments -C \\`);
    ownSpecs.forEach((spec, index) => {
      const suffix = index === ownSpecs.length - 1 ? ' \\' : ' \\';
      lines.push(`${indent}    ${spec}${suffix}`);
    });
    lines.push(`${indent}    '*:subcommand:->subcommand'`);
    lines.push(`${indent}  if [[ "$state" == "subcommand" ]]; then`);
    lines.push(
      `${indent}    _describe 'subcommand' subcommands_${dashToUnderscoreShell(entry.path)}`,
    );
    lines.push(`${indent}  fi`);
  } else {
    lines.push(
      `${indent}  _describe 'subcommand' subcommands_${dashToUnderscoreShell(entry.path)}`,
    );
  }
  lines.push(`${indent}else`);
  lines.push(`${indent}  case "${wordRef}" in`);
  for (const sub of subcommands) {
    const subPath = `${entry.path} ${sub.name}`;
    const childEntry: CommandEntry = { info: sub, path: subPath };
    lines.push(`${indent}    ${sub.name})`);
    renderZshBranch(childEntry, wordIndex + 1, depth + 2, lines);
    lines.push(`${indent}      ;;`);
  }
  lines.push(`${indent}  esac`);
  lines.push(`${indent}fi`);
}

function generateZsh(root: CompletionCommandInfo): string {
  const lines: string[] = [];
  lines.push('#compdef loom');
  lines.push('_loom_networks() {');
  lines.push('  local -a networks');
  lines.push(`  networks=(${VALID_NETWORK_NAMES.join(' ')})`);
  lines.push("  _describe 'network' networks");
  lines.push('}');
  lines.push('_loom_config_keys() {');
  lines.push('  local -a keys');
  lines.push('  keys=(${(f)"$(loom config list 2>/dev/null | sed -n \'s/[[:space:]]*=.*//p\')"})');
  lines.push("  _describe 'config key' keys");
  lines.push('}');
  lines.push('_loom() {');
  lines.push('  local -a commands');
  const commandDescriptions = root.subcommands
    .map(
      (sub) =>
        `'${escapeSingleQuoted(sub.name)}:${escapeSingleQuoted(sub.description || 'command')}'`,
    )
    .join(' ');
  lines.push(`  commands=(${commandDescriptions})`);
  lines.push('  if (( CURRENT == 2 )); then');
  lines.push("    _describe 'command' commands");
  lines.push('    return 0');
  lines.push('  fi');
  lines.push('  if [[ "${words[2]}" == -* ]]; then');
  lines.push(...zshArgumentsCall(root, '    '));
  lines.push('    return 0');
  lines.push('  fi');
  lines.push('  case "${words[2]}" in');
  for (const sub of root.subcommands) {
    const entry: CommandEntry = { info: sub, path: sub.name };
    lines.push(`    ${sub.name})`);
    renderZshBranch(entry, 3, 3, lines);
    lines.push('      ;;');
  }
  lines.push('  esac');
  lines.push('}');
  lines.push('compdef _loom loom');
  lines.push('');
  return lines.join('\n');
}

function fishCondition(entryPath: string): string {
  if (!entryPath) return '__fish_use_subcommand';
  const tokens = entryPath.split(' ');
  if (tokens.length === 1) {
    return `__fish_seen_subcommand_from ${tokens[0]}`;
  }
  return `__fish_seen_subcommand_from ${tokens[0]}; and __fish_seen_subcommand_from ${tokens[tokens.length - 1]}`;
}

function generateFish(root: CompletionCommandInfo): string {
  const entries = flattenCommands(root);
  const lines: string[] = [];
  lines.push('# fish completion for loom');
  lines.push('function __loom_networks');
  lines.push(`    printf '%s\\n' ${VALID_NETWORK_NAMES.join(' ')}`);
  lines.push('end');
  lines.push('function __loom_config_keys');
  lines.push("    loom config list 2>/dev/null | string replace -r '\\s*=.*$' ''");
  lines.push('end');

  for (const entry of entries) {
    const info = entry.info;
    if (entry.path === '') {
      lines.push(`complete -c loom -n '__fish_use_subcommand' -s h -l help -d 'display help'`);
      lines.push(`complete -c loom -n '__fish_use_subcommand' -s V -l version -d 'output version'`);
    }
    const condition = fishCondition(entry.path);
    const isRoot = entry.path === '';
    for (const sub of info.subcommands) {
      const subCondition = isRoot
        ? '__fish_use_subcommand'
        : `__fish_seen_subcommand_from ${entry.path.split(' ')[0]}; and not __fish_seen_subcommand_from ${info.subcommands
            .map((item) => item.name)
            .join(' ')}`;
      lines.push(
        `complete -c loom -n '${escapeSingleQuoted(subCondition)}' -a '${sub.name}' -d '${escapeFishDescription(sub.description || 'subcommand')}'`,
      );
    }
    for (const opt of info.options) {
      const parts = [`complete -c loom`];
      if (!isRoot) parts.push(`-n '${escapeSingleQuoted(condition)}'`);
      if (opt.short) parts.push(`-s ${opt.short.replace(/^-+/, '')}`);
      if (opt.long) parts.push(`-l ${opt.long.replace(/^--/, '')}`);
      if (opt.takesValue) parts.push('-r');
      if (opt.takesValue) {
        const valueKind = optionValueWho(opt);
        if (valueKind === 'network') {
          parts.push("-a '(__loom_networks)'");
        } else if (opt.choices && opt.choices.length > 0) {
          parts.push(`-a '${opt.choices.join(' ')}'`);
        }
      }
      if (opt.description) {
        parts.push(`-d '${escapeFishDescription(opt.description)}'`);
      }
      lines.push(parts.join(' '));
    }
    if (entry.path === 'config get' || entry.path === 'config unset') {
      lines.push(
        `complete -c loom -n '${escapeSingleQuoted(condition)}' -a '(__loom_config_keys)' -d 'config key'`,
      );
    }
    if (entry.path === 'config set') {
      lines.push(
        `complete -c loom -n '${escapeSingleQuoted(condition)}' -a 'network' -d 'config key'`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

function powershellTokenList(tokens: string[]): string {
  return `@(${tokens.map((token) => `'${escapePsSingle(token)}'`).join(', ')})`;
}

function generatePowerShell(root: CompletionCommandInfo): string {
  const entries = flattenCommands(root);
  const lines: string[] = [];
  lines.push('# PowerShell completion for loom');
  lines.push('$script:loomCommands = @{');
  for (const entry of entries) {
    const key = escapePsSingle(entry.path);
    let tokens = allWordTokens(entry);
    if (entry.path === 'config set') tokens = ['network', ...tokens];
    if (entry.path === 'config get' || entry.path === 'config unset') tokens = [];
    lines.push(`  '${key}' = ${powershellTokenList(tokens)}`);
  }
  lines.push('}');
  lines.push(`$script:loomNetworks = ${powershellTokenList([...VALID_NETWORK_NAMES])}`);
  lines.push(`$script:loomConfigPaths = ${powershellTokenList(['config get', 'config unset'])}`);
  lines.push('Register-ArgumentCompleter -Native -CommandName loom -ScriptBlock {');
  lines.push('  param($wordToComplete, $commandAst, $cursorPosition)');
  lines.push('  $tokens = @($commandAst.CommandElements | ForEach-Object { $_.Extent.Text })');
  lines.push('  $pathTokens = @()');
  lines.push('  for ($i = 1; $i -lt $tokens.Count; $i++) {');
  lines.push('    $token = $tokens[$i]');
  lines.push("    if ($token.StartsWith('-')) { continue }");
  lines.push('    if ($token -eq $wordToComplete -and $i -eq ($tokens.Count - 1)) { continue }');
  lines.push('    $pathTokens += $token');
  lines.push('  }');
  lines.push("  $pathKey = ($pathTokens -join ' ')");
  lines.push('  $prev = if ($tokens.Count -gt 1) { $tokens[$tokens.Count - 2] } else { "" }');
  lines.push('  $configKeys = @()');
  lines.push('  if ($script:loomConfigPaths -contains $pathKey) {');
  lines.push('    try {');
  lines.push(
    "      $configKeys = @(& loom config list 2>$null | ForEach-Object { ($_ -split '=')[0].Trim() } | Where-Object { $_ -ne '' })",
  );
  lines.push('    } catch {');
  lines.push('      $configKeys = @()');
  lines.push('    }');
  lines.push('  }');
  lines.push('  $suggestions = @()');
  lines.push("  if ($prev -in @('--network', '-n') -or ($pathKey -eq 'config set network')) {");
  lines.push('    $suggestions = $script:loomNetworks');
  lines.push('  } elseif ($configKeys.Count -gt 0) {');
  lines.push('    $suggestions = $configKeys');
  lines.push('  } elseif ($script:loomCommands.ContainsKey($pathKey)) {');
  lines.push('    $suggestions = $script:loomCommands[$pathKey]');
  lines.push('  } else {');
  lines.push("    $suggestions = $script:loomCommands['']");
  lines.push('  }');
  lines.push(
    '  $suggestions | Where-Object { $_ -like "$wordToComplete*" } | Sort-Object -Unique | ForEach-Object {',
  );
  lines.push(
    "    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
  );
  lines.push('  }');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

export function generateBashCompletion(program: Command): string {
  return generateBash(collectCompletionTree(program));
}

export function generateZshCompletion(program: Command): string {
  return generateZsh(collectCompletionTree(program));
}

export function generateFishCompletion(program: Command): string {
  return generateFish(collectCompletionTree(program));
}

export function generatePowerShellCompletion(program: Command): string {
  return generatePowerShell(collectCompletionTree(program));
}

export function generateCompletionScript(shell: CompletionShell, program: Command): string {
  switch (shell) {
    case 'bash':
      return generateBashCompletion(program);
    case 'zsh':
      return generateZshCompletion(program);
    case 'fish':
      return generateFishCompletion(program);
    case 'powershell':
      return generatePowerShellCompletion(program);
  }
}

export function getRootCommand(command: Command): Command {
  let current = command;
  while (current.parent) current = current.parent;
  return current;
}

export const completionCommand = new Command('completion')
  .description('Generate shell autocompletion scripts for bash, zsh, fish, or PowerShell')
  .argument('[shell]', 'Shell to generate completions for (bash, zsh, fish, powershell)')
  .option('-s, --shell <shell>', 'Shell to generate completions for')
  .option('--install-help', 'Print installation instructions for each shell')
  .action(
    (
      shellArg: string | undefined,
      options: { shell?: string; installHelp?: boolean },
      command: Command,
    ) => {
      try {
        const requestedShell = shellArg ?? options.shell;
        if (options.installHelp) {
          console.log(getInstallHelp(requestedShell));
          return;
        }
        const shell = validateShell(requestedShell ?? '');
        const root = getRootCommand(command);
        process.stdout.write(generateCompletionScript(shell, root));
      } catch (error: unknown) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        errorSafe('❌ Failed to generate shell completion:', message);
        process.exitCode = 1;
      }
    },
  );

// Keep the helper referenced so linting knows it is part of the public utility surface.
export const networkNamesForCompletion = bashNetworksList;
