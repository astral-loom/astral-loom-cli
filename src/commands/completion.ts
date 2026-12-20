import { Command } from 'commander';
import { VALID_NETWORK_NAMES } from '../network.js';
import { readConfig } from './config.js';
import { errorSafe } from '../utils/logger.js';

export type SupportedShell = 'bash' | 'zsh' | 'fish' | 'powershell';

export const SUPPORTED_SHELLS: readonly SupportedShell[] = [
  'bash',
  'zsh',
  'fish',
  'powershell',
] as const;

export interface CommandCompletionNode {
  name: string;
  description: string;
  options: { short?: string; long?: string; description: string }[];
  subcommands: CommandCompletionNode[];
}

export function isSupportedShell(value: string): value is SupportedShell {
  return (SUPPORTED_SHELLS as readonly string[]).includes(value);
}

export function introspectCommandTree(cmd: Command): CommandCompletionNode {
  const options = cmd.options.map((opt) => ({
    short: opt.short,
    long: opt.long,
    description: opt.description ?? '',
  }));

  const subcommands = cmd.commands.map((sub) => introspectCommandTree(sub));

  return {
    name: cmd.name(),
    description: cmd.description() ?? '',
    options,
    subcommands,
  };
}

function escapeSingleQuote(text: string): string {
  return text.replace(/'/g, "'\\''");
}

function escapeZshDesc(text: string): string {
  return text.replace(/[':]/g, ' ').replace(/\s+/g, ' ').trim();
}

function collectFlags(node: CommandCompletionNode): string[] {
  const flags: string[] = [];
  for (const opt of node.options) {
    if (opt.short) flags.push(opt.short);
    if (opt.long) flags.push(opt.long);
  }
  return flags;
}

export function generateBashCompletion(
  root: CommandCompletionNode,
  configKeys: string[] = [],
): string {
  const topCommands = root.subcommands.map((c) => c.name).join(' ');
  const networks = VALID_NETWORK_NAMES.join(' ');
  const savedKeys = configKeys.join(' ');

  const subCases = root.subcommands
    .map((cmd) => {
      const subs = cmd.subcommands.map((s) => s.name).join(' ');
      const flags = collectFlags(cmd).join(' ');
      const candidates = [subs, flags].filter(Boolean).join(' ');
      return `    ${cmd.name})\n      COMPREPLY=( $(compgen -W "${candidates}" -- "$cur") )\n      return 0\n      ;;`;
    })
    .join('\n');

  return [
    `# bash completion for ${root.name}`,
    `_${root.name}_completions() {`,
    '  local cur prev cmd',
    '  cur="${COMP_WORDS[COMP_CWORD]}"',
    '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
    '  cmd="${COMP_WORDS[1]}"',
    '',
    '  if [[ "$prev" == "-n" || "$prev" == "--network" ]]; then',
    `    COMPREPLY=( $(compgen -W "${networks}" -- "$cur") )`,
    '    return 0',
    '  fi',
    '',
    '  if [[ "$cmd" == "config" && ( "$prev" == "get" || "$prev" == "unset" ) ]]; then',
    `    COMPREPLY=( $(compgen -W "${savedKeys}" -- "$cur") )`,
    '    return 0',
    '  fi',
    '',
    '  if [[ $COMP_CWORD -eq 1 ]]; then',
    `    COMPREPLY=( $(compgen -W "${topCommands}" -- "$cur") )`,
    '    return 0',
    '  fi',
    '',
    '  case "$cmd" in',
    subCases,
    '  esac',
    '}',
    `complete -F _${root.name}_completions ${root.name}`,
    '',
  ].join('\n');
}

export function generateZshCompletion(
  root: CommandCompletionNode,
  configKeys: string[] = [],
): string {
  const cmdSpecs = root.subcommands
    .map((cmd) => `    '${cmd.name}:${escapeZshDesc(cmd.description)}'`)
    .join('\n');
  const networks = VALID_NETWORK_NAMES.join(' ');
  const savedKeys = configKeys.join(' ');

  const subCases = root.subcommands
    .map((cmd) => {
      const subs = cmd.subcommands
        .map((s) => `'${s.name}:${escapeZshDesc(s.description)}'`)
        .join(' ');
      const flags = collectFlags(cmd).join(' ');
      return [
        `        ${cmd.name})`,
        subs ? `          local -a subcmds=(${subs})` : '          local -a subcmds=()',
        `          _describe 'subcommand' subcmds`,
        flags ? `          compadd -- ${flags}` : '',
        '          ;;',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  return [
    `#compdef ${root.name}`,
    `_${root.name}() {`,
    '  local -a commands',
    '  commands=(',
    cmdSpecs,
    '  )',
    `  local -a networks=(${networks})`,
    `  local -a config_keys=(${savedKeys})`,
    '',
    '  if [[ "${words[CURRENT-1]}" == "-n" || "${words[CURRENT-1]}" == "--network" ]]; then',
    '    compadd -- $networks',
    '    return',
    '  fi',
    '  if [[ "${words[2]}" == "config" && ( "${words[3]}" == "get" || "${words[3]}" == "unset" ) ]]; then',
    '    compadd -- $config_keys',
    '    return',
    '  fi',
    '',
    '  _arguments -C \\',
    `    '1:command:->cmds' \\`,
    `    '*::arg:->args'`,
    '',
    '  case "$state" in',
    '    cmds)',
    `      _describe 'command' commands`,
    '      ;;',
    '    args)',
    '      case "${words[1]}" in',
    subCases,
    '      esac',
    '      ;;',
    '  esac',
    '}',
    `compdef _${root.name} ${root.name}`,
    '',
  ].join('\n');
}

export function generateFishCompletion(
  root: CommandCompletionNode,
  configKeys: string[] = [],
): string {
  const lines: string[] = [`# fish completion for ${root.name}`];
  const networks = VALID_NETWORK_NAMES.join(' ');

  for (const cmd of root.subcommands) {
    lines.push(
      `complete -c ${root.name} -f -n "__fish_use_subcommand" -a "${cmd.name}" -d '${escapeSingleQuote(cmd.description)}'`,
    );
    for (const sub of cmd.subcommands) {
      lines.push(
        `complete -c ${root.name} -f -n "__fish_seen_subcommand_from ${cmd.name}" -a "${sub.name}" -d '${escapeSingleQuote(sub.description)}'`,
      );
    }
    for (const opt of cmd.options) {
      const longFlag = opt.long ? `-l ${opt.long.replace(/^--/, '')}` : '';
      const shortFlag = opt.short ? `-s ${opt.short.replace(/^-/, '')}` : '';
      const spec = [shortFlag, longFlag].filter(Boolean).join(' ');
      if (spec) {
        lines.push(
          `complete -c ${root.name} -n "__fish_seen_subcommand_from ${cmd.name}" ${spec} -d '${escapeSingleQuote(opt.description)}'`,
        );
      }
    }
  }

  lines.push(`complete -c ${root.name} -f -l network -s n -a "${networks}" -d 'Stellar network'`);
  if (configKeys.length > 0) {
    lines.push(
      `complete -c ${root.name} -f -n "__fish_seen_subcommand_from config" -a "${configKeys.join(' ')}" -d 'Saved config key'`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function generatePowerShellCompletion(
  root: CommandCompletionNode,
  configKeys: string[] = [],
): string {
  const topCommands = root.subcommands.map((c) => `'${c.name}'`).join(', ');
  const networks = VALID_NETWORK_NAMES.map((n) => `'${n}'`).join(', ');
  const savedKeys = configKeys.map((k) => `'${k}'`).join(', ');

  const subMapEntries = root.subcommands
    .map((cmd) => {
      const items = [...cmd.subcommands.map((s) => s.name), ...collectFlags(cmd)]
        .map((v) => `'${v}'`)
        .join(', ');
      return `    '${cmd.name}' = @(${items})`;
    })
    .join('\n');

  return [
    `# PowerShell completion for ${root.name}`,
    `Register-ArgumentCompleter -Native -CommandName '${root.name}' -ScriptBlock {`,
    '  param($wordToComplete, $commandAst, $cursorPosition)',
    `  $commands = @(${topCommands})`,
    `  $networks = @(${networks})`,
    `  $configKeys = @(${savedKeys})`,
    '  $subcommands = @{',
    subMapEntries,
    '  }',
    '  $tokens = $commandAst.ToString().Split(" ", [System.StringSplitOptions]::RemoveEmptyEntries)',
    '  if ($tokens.Length -ge 2 -and ($tokens[-1] -eq "-n" -or $tokens[-1] -eq "--network")) {',
    '    $networks | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {',
    "      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
    '    }',
    '    return',
    '  }',
    '  if ($tokens.Length -le 1) {',
    '    $commands | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {',
    "      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
    '    }',
    '    return',
    '  }',
    '  $cmd = $tokens[1]',
    '  if ($cmd -eq "config" -and $tokens.Length -ge 3 -and ($tokens[2] -eq "get" -or $tokens[2] -eq "unset")) {',
    '    $configKeys | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {',
    "      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
    '    }',
    '    return',
    '  }',
    '  if ($subcommands.ContainsKey($cmd)) {',
    '    $subcommands[$cmd] | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {',
    "      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

export function generateCompletionScript(
  shell: SupportedShell,
  rootProgram: Command,
  configKeys: string[] = Object.keys(readConfig()),
): string {
  const tree = introspectCommandTree(rootProgram);
  switch (shell) {
    case 'bash':
      return generateBashCompletion(tree, configKeys);
    case 'zsh':
      return generateZshCompletion(tree, configKeys);
    case 'fish':
      return generateFishCompletion(tree, configKeys);
    case 'powershell':
      return generatePowerShellCompletion(tree, configKeys);
  }
}

export function getInstallHelp(shell: SupportedShell): string {
  switch (shell) {
    case 'bash':
      return [
        '# Bash installation:',
        'loom completion bash > ~/.local/share/bash-completion/completions/loom',
        '# Or add to ~/.bashrc:',
        'eval "$(loom completion bash)"',
      ].join('\n');
    case 'zsh':
      return [
        '# Zsh installation:',
        'loom completion zsh > "${fpath[1]}/_loom"',
        '# Then reload completions:',
        'autoload -Uz compinit && compinit',
      ].join('\n');
    case 'fish':
      return [
        '# Fish installation:',
        'loom completion fish > ~/.config/fish/completions/loom.fish',
      ].join('\n');
    case 'powershell':
      return [
        '# PowerShell installation (add to $PROFILE):',
        'loom completion powershell | Out-String | Invoke-Expression',
      ].join('\n');
  }
}

export const completionCommand = new Command('completion')
  .description('Generate shell autocompletion scripts for bash, zsh, fish, and PowerShell')
  .argument('<shell>', `Target shell (${SUPPORTED_SHELLS.join(', ')})`)
  .option('--install-help', 'Print installation instructions for the specified shell')
  .action((shellArg: string, options: { installHelp?: boolean }, command: Command) => {
    const normalized = shellArg.trim().toLowerCase();
    if (!isSupportedShell(normalized)) {
      errorSafe(
        `Unsupported shell "${shellArg}". Supported shells: ${SUPPORTED_SHELLS.join(', ')}`,
      );
      process.exitCode = 1;
      return;
    }

    if (options.installHelp) {
      console.log(getInstallHelp(normalized));
      return;
    }

    const rootProgram = command.parent ?? command;
    const script = generateCompletionScript(normalized, rootProgram);
    console.log(script.trimEnd());
  });
