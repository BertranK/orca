import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import type { CommandSpec } from '../discovery/command-spec'

export const BOT_SPEED_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['bot', 'speed'],
    summary: "Show each bot's saved default speed and active Home Chat speed (Fast mode)",
    usage: 'orca bot speed [--bot <name|id> | --agent <agent> | --all] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'bot', 'agent', 'all'],
    notes: [
      "Run from a bot's chat with no selector it shows that bot; outside a bot's chat it lists all bots on this host.",
      "Shows both the bot's saved default (new chats and background runs) and its active Home Chat speed when one is open.",
      "Supported tiers come from the bot's model catalog (e.g. default/priority/ultrafast on Codex, standard/fast on Claude Code)."
    ],
    examples: [
      'orca bot speed',
      'orca bot speed --agent codex --json',
      'orca bot speed --bot reviewer'
    ]
  },
  {
    path: ['bot', 'speed', 'set'],
    summary: 'Turn Fast mode on or off, or set a speed tier, for one or more bots',
    usage:
      'orca bot speed set [--bot <name|id> | --agent <agent> | --all] (--on | --off | --tier <tier> | --inherit) [--default-only | --home-only] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'bot',
      'agent',
      'all',
      'on',
      'off',
      'tier',
      'inherit',
      'default-only',
      'home-only'
    ],
    booleanFlags: ['on', 'off', 'inherit', 'default-only', 'home-only'],
    notes: [
      '--on turns Fast mode on; --off forces Standard (default on Codex, overriding ~/.codex/config.toml).',
      "--tier <tier> picks a model-listed speed such as priority, ultrafast, or default; --inherit clears the bot's saved speed override.",
      "Applies to both the bot's saved default and its active Home Chat unless --default-only or --home-only is passed.",
      "Run inside a bot's chat with no selector it updates that bot; elsewhere pass --bot, --agent, or --all."
    ],
    examples: [
      'orca bot speed set --agent codex --on',
      'orca bot speed set --agent codex --off',
      'orca bot speed set --bot reviewer --tier ultrafast',
      'orca bot speed set --bot reviewer --inherit --default-only'
    ]
  }
]
