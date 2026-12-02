import { applyHomeChatSpeedOption } from './bot-speed-home-option'
import type { Bot } from '../../shared/bot-types'
import { waitForPromiseWithSignal } from '../../shared/concurrency/abort-signal-reason'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'
import { errorMessage } from '../../shared/errors/error-message'
import {
  applyBotLaunchSpeedChange,
  resolveBotSpeedRequest,
  summarizeBotSpeedState,
  type BotSpeedRequest,
  type BotSpeedScope,
  type BotSpeedSetOutcomeEntry
} from './bot-speed-resolution'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  readAgentSessionRecordStore,
  resolveLineageRunningSession
} from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import {
  buildHomeChatSpeedView,
  savedSpeedOption,
  type BotSpeedOperation,
  type InspectedBotSpeed
} from './bot-speed-catalog'
import { botBackgroundLaunchModel } from './bot-start-options'

export {
  inspectBotSpeed,
  runWithBotSpeedCatalog,
  type BotSpeedOperation,
  type CatalogSnapshot,
  type InspectedBotSpeed
} from './bot-speed-catalog'
export { botSpeedMechanism, resolveSpeedTargetBots } from './bot-speed-target'

function sameLaunch(a: Bot['launch'], b: Bot['launch']): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

const botSpeedWrites = new Map<string, Promise<void>>()

export function applyBotSpeedChange(
  runtime: OrcaRuntimeService,
  host: StructuredAgentSessionHost | null,
  inspected: InspectedBotSpeed,
  request: BotSpeedRequest,
  scope: BotSpeedScope,
  operation: BotSpeedOperation
): Promise<BotSpeedSetOutcomeEntry> {
  let admitted = false
  const queued = runKeyedSerializedOperation(botSpeedWrites, inspected.bot.id, () => {
    operation.check()
    admitted = true
    return applyBotSpeedChangeInOrder(runtime, host, inspected, request, scope, operation)
  })
  // A waiting caller can leave the queue; an admitted mutation must report how it settles.
  return waitForPromiseWithSignal(queued, operation.signal).catch((error: unknown) => {
    if (admitted) {
      return queued
    }
    throw error
  })
}

async function applyBotSpeedChangeInOrder(
  runtime: OrcaRuntimeService,
  host: StructuredAgentSessionHost | null,
  inspected: InspectedBotSpeed,
  request: BotSpeedRequest,
  scope: BotSpeedScope,
  operation: BotSpeedOperation
): Promise<BotSpeedSetOutcomeEntry> {
  const { bot, mechanism, entry, defaultCapability, homeCapability, homeSessionId, homeRecord } =
    inspected
  const outcomeEntry = (
    status: BotSpeedSetOutcomeEntry['status'],
    fields: Partial<BotSpeedSetOutcomeEntry>
  ): BotSpeedSetOutcomeEntry => ({
    botId: bot.id,
    name: bot.name,
    agent: bot.agent,
    status,
    defaultChanged: false,
    homeChatChanged: false,
    defaultSpeed: entry.defaultSpeed,
    homeChat: entry.homeChat,
    ...fields
  })
  if (mechanism === 'unsupported') {
    return outcomeEntry('skipped', {
      reason: defaultCapability.unsupportedReason ?? `${bot.agent} does not support Fast mode.`
    })
  }
  const applyDefault = scope !== 'home-only'
  const applyHome = scope !== 'default-only' && request.mode !== 'inherit'
  if (applyHome && inspected.homeUnavailableReason) {
    return outcomeEntry('failed', { reason: inspected.homeUnavailableReason })
  }
  const defaultRes = applyDefault ? resolveBotSpeedRequest(request, defaultCapability) : null
  if (defaultRes && !defaultRes.ok) {
    return outcomeEntry('skipped', { reason: defaultRes.reason })
  }
  if (scope === 'home-only' && (!homeSessionId || !homeRecord)) {
    return outcomeEntry('skipped', { reason: 'Bot has no active Home Chat yet.' })
  }
  if (scope === 'home-only' && !inspected.homeMatchesAgent) {
    return outcomeEntry('skipped', {
      reason: 'Active Home Chat runs a different agent than this bot.'
    })
  }
  const homeRes =
    applyHome && homeSessionId && homeRecord && inspected.homeMatchesAgent && homeCapability
      ? resolveBotSpeedRequest(request, homeCapability)
      : null
  if (homeRes && !homeRes.ok) {
    return outcomeEntry('skipped', { reason: homeRes.reason })
  }
  const homePick =
    homeRes?.ok && homeRes.value !== null && homeSessionId && homeRecord
      ? { id: homeSessionId, record: homeRecord, key: homeRes.key, value: homeRes.value }
      : null
  if (homePick && !host) {
    return outcomeEntry('failed', { reason: 'Structured session host is unavailable.' })
  }
  const readBot = (): Bot => {
    const current = runtime.bots.list().find((item) => item.id === bot.id)
    if (!current) {
      throw new Error('Bot was deleted before its speed could be updated.')
    }
    return current
  }
  const checkBot = (current: Bot): void => {
    operation.check()
    if (
      current.agent !== bot.agent ||
      current.folderWorkspaceId !== bot.folderWorkspaceId ||
      (applyHome && current.chatSessionId !== bot.chatSessionId)
    ) {
      throw new Error('Bot setup changed while its speed was being validated. Retry the command.')
    }
  }
  const readHome = () => {
    const store = readAgentSessionRecordStore()
    const running = bot.chatSessionId && resolveLineageRunningSession(store, bot.chatSessionId)
    if (
      !running ||
      running.kind !== 'here' ||
      running.sessionId !== homeSessionId ||
      running.record.provider !== bot.agent
    ) {
      throw new Error('The active Home Chat changed while its speed was being validated.')
    }
    return running.record
  }
  const checkHome = (): void => {
    if (homePick) {
      const current = readHome()
      if (
        current.options?.model !== homePick.record.options?.model ||
        current.options?.[homePick.key] !== homePick.record.options?.[homePick.key]
      ) {
        throw new Error('Home Chat options changed while its speed was being validated.')
      }
    }
  }
  const checkDefault = (): void => {
    operation.check()
    if (inspected.defaultCatalogCurrent?.() === false) {
      throw new Error('The bot launch catalog changed while its speed was being validated.')
    }
  }
  let updatedBot = bot
  let defaultWrite: { before: Bot['launch']; after: Bot['launch'] } | undefined
  let latestHomeRecord = homeRecord
  let homeWriteStarted = false
  let homeChatChanged = false
  let reason: string | undefined
  let rollbackError: string | undefined
  const uncertainScopes: NonNullable<BotSpeedSetOutcomeEntry['uncertainScopes']> = []
  try {
    checkBot(readBot())
    checkHome()
    if (defaultRes?.ok) {
      updatedBot = await runtime.bots.update(
        bot.id,
        (current) => {
          checkBot(current)
          const model = botBackgroundLaunchModel(
            () => runtime.requireStore().getSettings(),
            current
          )
          if (model !== inspected.backgroundModel) {
            throw new Error('The bot launch model changed while its speed was being validated.')
          }
          const { next, changed } = applyBotLaunchSpeedChange(current.launch, defaultRes)
          if (!changed) {
            return null
          }
          defaultWrite = { before: current.launch, after: next }
          return { launch: next ?? null }
        },
        checkDefault
      )
    }
    if (homePick && host && homePick.record.options?.[homePick.key] !== homePick.value) {
      await applyHomeChatSpeedOption(host, homePick.id, homePick.key, homePick.value, () => {
        checkBot(readBot())
        checkHome()
        homeWriteStarted = true
      })
      homeChatChanged = true
      latestHomeRecord = {
        ...homePick.record,
        options: { ...homePick.record.options, [homePick.key]: homePick.value }
      }
    } else {
      checkHome()
    }
  } catch (error) {
    reason = errorMessage(error)
    if (homeWriteStarted && homePick) {
      try {
        latestHomeRecord = readHome()
        homeChatChanged = latestHomeRecord.options?.[homePick.key] === homePick.value
      } catch {
        latestHomeRecord = null
        uncertainScopes.push('homeChat')
      }
    }
    if (defaultWrite && !homeChatChanged) {
      const { before, after } = defaultWrite
      try {
        updatedBot = readBot()
        if (!sameLaunch(updatedBot.launch, before)) {
          operation.check()
          updatedBot = await runtime.bots.update(
            bot.id,
            (current) => {
              if (current.agent !== bot.agent || !sameLaunch(current.launch, after)) {
                throw new Error('Bot defaults changed concurrently.')
              }
              return { launch: before ?? null }
            },
            operation.check
          )
        }
      } catch (rollback) {
        rollbackError = errorMessage(rollback)
        try {
          updatedBot = readBot()
        } catch {
          uncertainScopes.push('default')
        }
      }
    }
  }
  const defaultChanged =
    defaultWrite !== undefined && !sameLaunch(updatedBot.launch, defaultWrite.before)
  const nextDefaultSpeed = summarizeBotSpeedState({
    agent: updatedBot.agent,
    mechanism,
    saved: savedSpeedOption(updatedBot.launch?.options, mechanism),
    capability: defaultCapability
  })
  const homeChatSkippedReason =
    !applyHome || homeRes
      ? undefined
      : !homeSessionId
        ? 'No active Home Chat yet; saved default will apply when started.'
        : 'Active Home Chat runs another agent and will reset on next use.'
  const nextHome =
    latestHomeRecord && homeSessionId && inspected.homeMatchesAgent
      ? buildHomeChatSpeedView({
          bot: updatedBot,
          mechanism,
          homeSessionId,
          homeRecord: latestHomeRecord,
          homeOptions: inspected.homeOptions
        }).view
      : null
  return outcomeEntry(
    reason !== undefined ? 'failed' : defaultChanged || homeChatChanged ? 'updated' : 'unchanged',
    {
      defaultChanged,
      homeChatChanged,
      ...(homeChatSkippedReason ? { homeChatSkippedReason } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(rollbackError ? { rollbackError } : {}),
      ...(uncertainScopes.length ? { uncertainScopes } : {}),
      defaultSpeed: nextDefaultSpeed,
      homeChat: nextHome
    }
  )
}
