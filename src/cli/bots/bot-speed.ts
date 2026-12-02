import { BOT_AGENTS, isBotAgent, type BotAgent } from '../../shared/bot-types'
import {
  BOT_SPEED_RPC_TIMEOUT_MS,
  type BotSpeedListResult,
  type BotSpeedScope,
  type BotSpeedSetResult
} from '../../shared/bots/bot-speed-types'
import { getOptionalStringFlag } from '../arguments/flags'
import { callerChat } from '../automations/automation-caller-chat'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { formatBotSpeedList, formatBotSpeedSetResult } from './bot-speed-format'

type TargetSelection = {
  bot?: string
  agent?: BotAgent
  all?: boolean
}

function parseTargetFlags(flags: Map<string, string | boolean>): TargetSelection {
  const bot = getOptionalStringFlag(flags, 'bot')
  const rawAgent = getOptionalStringFlag(flags, 'agent')
  const all = flags.get('all') === true
  const count = (bot ? 1 : 0) + (rawAgent ? 1 : 0) + (all ? 1 : 0)
  if (count > 1) {
    throw new RuntimeClientError('invalid_argument', 'Use only one of --bot, --agent, or --all.')
  }
  let agent: BotAgent | undefined
  if (rawAgent !== undefined) {
    const normalized = rawAgent.toLowerCase()
    if (!isBotAgent(normalized)) {
      throw new RuntimeClientError(
        'invalid_argument',
        `--agent is one of: ${BOT_AGENTS.join(', ')}`
      )
    }
    agent = normalized
  }
  return {
    ...(bot ? { bot } : {}),
    ...(agent ? { agent } : {}),
    ...(all ? { all: true } : {})
  }
}

export function parseBotSpeedListArgs(flags: Map<string, string | boolean>): TargetSelection {
  return parseTargetFlags(flags)
}

export function parseBotSpeedSetArgs(flags: Map<string, string | boolean>): TargetSelection & {
  mode: 'on' | 'off' | 'tier' | 'inherit'
  tier?: string
  scope?: BotSpeedScope
} {
  const target = parseTargetFlags(flags)
  const on = flags.get('on') === true
  const off = flags.get('off') === true
  const inherit = flags.get('inherit') === true
  const tier = getOptionalStringFlag(flags, 'tier')
  const modeCount = (on ? 1 : 0) + (off ? 1 : 0) + (inherit ? 1 : 0) + (tier ? 1 : 0)
  if (modeCount === 0) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Pass one of --on, --off, --tier <tier>, or --inherit.'
    )
  }
  if (modeCount > 1) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Use only one of --on, --off, --tier <tier>, or --inherit.'
    )
  }
  const defaultOnly = flags.get('default-only') === true
  const homeOnly = flags.get('home-only') === true
  if (defaultOnly && homeOnly) {
    throw new RuntimeClientError('invalid_argument', 'Use --default-only or --home-only, not both.')
  }
  if (inherit && homeOnly) {
    throw new RuntimeClientError(
      'invalid_argument',
      '--inherit only applies to saved defaults; omit --home-only or pass --off instead.'
    )
  }
  const mode = on ? 'on' : off ? 'off' : inherit ? 'inherit' : 'tier'
  const scope: BotSpeedScope | undefined = defaultOnly
    ? 'default-only'
    : homeOnly
      ? 'home-only'
      : undefined
  return {
    ...target,
    mode,
    ...(tier ? { tier } : {}),
    ...(scope ? { scope } : {})
  }
}

function explainBotSpeedRpcError(error: unknown): unknown {
  if (error instanceof RuntimeClientError && error.code === 'method_not_found') {
    return new RuntimeClientError(
      'incompatible_runtime',
      'This Orca host does not support `orca bot speed` yet. Update Orca on that host.'
    )
  }
  return error
}

export const BOT_SPEED_HANDLERS: Record<string, CommandHandler> = {
  'bot speed': async ({ flags, client, json }) => {
    const target = parseBotSpeedListArgs(flags)
    const result = await client
      .call<BotSpeedListResult>(
        'bots.speed.list',
        {
          ...callerChat(),
          ...target
        },
        { timeoutMs: BOT_SPEED_RPC_TIMEOUT_MS }
      )
      .catch((error: unknown) => {
        throw explainBotSpeedRpcError(error)
      })
    printResult(result, json, formatBotSpeedList)
    if (result.result.failures?.length) {
      process.exitCode = 1
    }
  },
  'bot speed set': async ({ flags, client, json }) => {
    const parsed = parseBotSpeedSetArgs(flags)
    const result = await client
      .call<BotSpeedSetResult>(
        'bots.speed.set',
        {
          ...callerChat(),
          ...parsed
        },
        { timeoutMs: BOT_SPEED_RPC_TIMEOUT_MS }
      )
      .catch((error: unknown) => {
        throw explainBotSpeedRpcError(error)
      })
    printResult(result, json, formatBotSpeedSetResult)
    if (result.result.summary.failed > 0) {
      process.exitCode = 1
    }
  }
}
