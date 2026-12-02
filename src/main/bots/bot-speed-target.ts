import { botOfAddress, parseBotAddress } from '../../shared/bot-roster'
import type { Bot } from '../../shared/bot-types'
import type { BotSpeedMechanism } from '../../shared/bots/bot-speed-types'
import { structuredAgentRuntimeMetadata } from '../runtime/agent-session/installation/structured-agent-runtime-metadata'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { InvalidArgumentError } from '../runtime/rpc/core'
import { botOfSession } from './bot-session-tabs'

export function botSpeedMechanism(agent: string): BotSpeedMechanism {
  const acceptsKey = structuredAgentRuntimeMetadata(agent)?.definition.restingOptions.acceptsKey
  if (!acceptsKey) {
    return 'unsupported'
  }
  if (acceptsKey('serviceTier')) {
    return 'serviceTier'
  }
  return acceptsKey('fastMode') ? 'fastMode' : 'unsupported'
}

export function resolveSpeedTargetBots(
  runtime: Pick<OrcaRuntimeService, 'bots'>,
  params: { bot?: string; agent?: Bot['agent']; all?: boolean; callerSessionId?: string },
  pairedDeviceId: string | undefined,
  requireExplicitWhenNoCaller: boolean
): { bots: Bot[]; singleTarget: boolean } {
  const allBots = runtime.bots.list()
  if (params.bot) {
    const selector = parseBotAddress(params.bot) ?? params.bot
    const match = botOfAddress(allBots, selector)
    if (!match) {
      throw new InvalidArgumentError(`No bot named ${params.bot}`)
    }
    return { bots: [match], singleTarget: true }
  }
  if (params.agent) {
    const matched = allBots.filter((entry) => entry.agent === params.agent)
    if (matched.length === 0 && requireExplicitWhenNoCaller) {
      throw new InvalidArgumentError(`No ${params.agent} bots found.`)
    }
    return { bots: matched, singleTarget: false }
  }
  if (params.all) {
    if (allBots.length === 0 && requireExplicitWhenNoCaller) {
      throw new InvalidArgumentError('No bots configured.')
    }
    return { bots: allBots, singleTarget: false }
  }
  const caller = pairedDeviceId === undefined ? params.callerSessionId : undefined
  const callerBot = caller ? botOfSession(runtime.bots, caller) : null
  if (callerBot) {
    return { bots: [callerBot], singleTarget: true }
  }
  if (requireExplicitWhenNoCaller) {
    throw new InvalidArgumentError(
      'Specify --bot <name|id>, --agent <agent>, or --all (or run from inside a bot chat).'
    )
  }
  return { bots: allBots, singleTarget: false }
}
