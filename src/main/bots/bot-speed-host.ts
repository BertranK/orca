import { computeAgentSessionPayloadFingerprint } from '../../shared/agent-session/lifecycle/operations/agent-session-mutation-envelope'
import {
  applyBotLaunchSpeedChange,
  resolveBotSpeedRequest,
  summarizeBotSpeedState,
  type BotSpeedRequest,
  type BotSpeedScope,
  type BotSpeedSetOutcomeEntry
} from './bot-speed-resolution'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { mintAgentSessionOperationId } from '../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'
import {
  buildHomeChatSpeedView,
  savedSpeedOption,
  type InspectedBotSpeed
} from './bot-speed-catalog'

export {
  inspectBotSpeed,
  runWithBotSpeedCatalog,
  type CatalogSnapshot,
  type InspectedBotSpeed
} from './bot-speed-catalog'
export { botSpeedMechanism, resolveSpeedTargetBots } from './bot-speed-target'

async function applyHomeChatSpeedOption(
  host: StructuredAgentSessionHost,
  sessionId: string,
  key: 'serviceTier' | 'fastMode',
  value: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const payloadFingerprint = computeAgentSessionPayloadFingerprint({
    method: 'agentSession.setOption',
    sessionId,
    fields: { key, value }
  })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const expectedRuntimeFence =
      host.deps.store.getRecord?.(sessionId)?.lease.runtimeFence ??
      readAgentSessionRecordStore()?.getRecord(sessionId)?.currentFence ??
      null
    const outcome = await host.setOption(
      { callerKey: 'cli:bot-speed', readsOptionsWithoutModel: true },
      {
        envelope: {
          sessionId,
          clientOperationId: mintAgentSessionOperationId(Date.now()),
          expectedRuntimeFence,
          payloadFingerprint
        },
        key,
        value
      }
    )
    if (outcome.ok) {
      return { ok: true }
    }
    if (attempt === 0 && outcome.refusal.code === 'agent_session_checkpoint_stale') {
      continue
    }
    return { ok: false, error: outcome.refusal.message }
  }
  return { ok: false, error: 'Failed to update active Home Chat speed.' }
}

export async function applyBotSpeedChange(
  runtime: OrcaRuntimeService,
  host: StructuredAgentSessionHost | null,
  inspected: InspectedBotSpeed,
  request: BotSpeedRequest,
  scope: BotSpeedScope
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
  let updatedBot = bot
  let defaultChanged = false
  if (defaultRes?.ok) {
    updatedBot = await runtime.bots.update(bot.id, (current) => {
      if (current.agent !== bot.agent) {
        return null
      }
      const { next, changed } = applyBotLaunchSpeedChange(current.launch, defaultRes)
      if (!changed) {
        return null
      }
      defaultChanged = true
      return { launch: next ?? null }
    })
  }
  const nextDefaultSpeed = summarizeBotSpeedState({
    agent: updatedBot.agent,
    mechanism,
    saved: savedSpeedOption(updatedBot.launch?.options, mechanism),
    capability: defaultCapability
  })
  let homeChatChanged = false
  let homeChatSkippedReason: string | undefined
  if (applyHome) {
    if (!homeSessionId || !homeRecord) {
      homeChatSkippedReason = 'No active Home Chat yet; saved default will apply when started.'
    } else if (!inspected.homeMatchesAgent) {
      homeChatSkippedReason = 'Active Home Chat runs another agent and will reset on next use.'
    } else if (homeRes?.ok && homeRes.value !== null) {
      if (homeRecord.options?.[homeRes.key] !== homeRes.value) {
        const activeHost = host ?? getStructuredAgentSessionHost()
        if (!activeHost) {
          return outcomeEntry('failed', {
            defaultChanged,
            reason: 'Structured session host is unavailable.',
            defaultSpeed: nextDefaultSpeed
          })
        }
        const applied = await applyHomeChatSpeedOption(
          activeHost,
          homeSessionId,
          homeRes.key,
          homeRes.value
        )
        if (!applied.ok) {
          return outcomeEntry('failed', {
            defaultChanged,
            reason: applied.error,
            defaultSpeed: nextDefaultSpeed
          })
        }
        homeChatChanged = true
      }
    }
  }
  const latestHomeRecord = homeSessionId
    ? (readAgentSessionRecordStore()?.getRecord(homeSessionId) ?? homeRecord)
    : null
  const nextHome =
    latestHomeRecord && homeSessionId && inspected.homeMatchesAgent
      ? buildHomeChatSpeedView({
          bot: updatedBot,
          mechanism,
          homeSessionId,
          homeRecord: latestHomeRecord,
          homeOptions: inspected.homeOptions,
          catalog: {
            models: inspected.models,
            known: inspected.catalogKnown,
            ...(inspected.fastModeSupport ? { fastModeSupport: inspected.fastModeSupport } : {})
          }
        }).view
      : entry.homeChat
  return outcomeEntry(defaultChanged || homeChatChanged ? 'updated' : 'unchanged', {
    defaultChanged,
    homeChatChanged,
    ...(homeChatSkippedReason ? { homeChatSkippedReason } : {}),
    defaultSpeed: nextDefaultSpeed,
    homeChat: nextHome
  })
}
