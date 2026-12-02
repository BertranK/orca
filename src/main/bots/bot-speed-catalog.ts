import type { AgentSessionModelCatalogResult } from '../../shared/agent-session/agent-session-wire'
import type { AgentSessionOptionsResult } from '../../shared/agent-session/options/protocol/agent-session-options-result'
import type { AgentSessionConversationView } from '../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { Bot } from '../../shared/bot-types'
import { waitForPromiseWithSignal } from '../../shared/concurrency/abort-signal-reason'
import {
  describeBotSpeedCapability,
  summarizeBotSpeedState,
  type BotSpeedCapability,
  type BotSpeedHomeChatView,
  type BotSpeedMechanism,
  type BotSpeedStatusEntry
} from './bot-speed-resolution'
import { AGENT_MODEL_CATALOG_PICKER_WAIT_MS } from '../native-chat/agent-model-catalog/agent-model-catalog-listing-waiters'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  readAgentSessionRecordStore,
  resolveLineageRunningSession
} from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { botHomeFolder } from './bot-home'
import { botBackgroundLaunchModel } from './bot-start-options'
import { botSpeedMechanism } from './bot-speed-target'

export type CatalogSnapshot = {
  models: AgentSessionOptionsResult['models']
  known: boolean
  fastModeSupport?: AgentSessionOptionsResult['fastModeSupport']
  current?: () => boolean
}

export type InspectedBotSpeed = {
  bot: Bot
  mechanism: BotSpeedMechanism
  entry: BotSpeedStatusEntry
  defaultCapability: BotSpeedCapability
  homeCapability: BotSpeedCapability | null
  homeSessionId: string | null
  homeRecord: AgentSessionConversationView | null
  homeMatchesAgent: boolean
  homeOptions: AgentSessionOptionsResult | null
  homeUnavailableReason: string | null
  backgroundModel: string | undefined
  defaultCatalogCurrent?: () => boolean
}

export type BotSpeedOperation = {
  signal: AbortSignal
  deadline: number
  check: () => void
}

const UNKNOWN_CATALOG: CatalogSnapshot = { models: [], known: false }
const UNSUPPORTED_CATALOG: CatalogSnapshot = { models: [], known: true }

async function readBotCatalogSnapshot(
  runtime: OrcaRuntimeService,
  host: StructuredAgentSessionHost | null,
  bot: Bot,
  cache: Map<string, Promise<CatalogSnapshot>>,
  operation: BotSpeedOperation,
  selectedModel: string | undefined,
  waitForCatalog: boolean
): Promise<CatalogSnapshot> {
  const workspacePath = botHomeFolder(bot)
  const key = JSON.stringify([bot.agent, workspacePath, selectedModel])
  const existing = cache.get(key)
  if (existing) {
    return existing
  }
  const task = (async (): Promise<CatalogSnapshot> => {
    operation.check()
    const catalog = host?.deps.modelCatalog ?? (await runtime.structuredAgentModelCatalog())
    operation.check()
    if (!catalog) {
      return UNKNOWN_CATALOG
    }
    // A recordless read resolves the new chat's account and this bot folder's provider config.
    const params = { agent: bot.agent, workspacePath, selectedModel }
    const deadline = Math.min(operation.deadline, Date.now() + AGENT_MODEL_CATALOG_PICKER_WAIT_MS)
    const readOperation = catalog.captureRead({ ...params, deadline, signal: operation.signal })
    const saved = { ...params, savedOnly: true, operation: readOperation }
    let res: AgentSessionModelCatalogResult = await catalog.prepareSaved(saved)
    operation.check()
    if (res.origin === 'unknown' && waitForCatalog) {
      res = await catalog.read({
        ...params,
        waitForListing: true,
        deadline,
        operation: readOperation
      })
    }
    operation.check()
    if (res.origin === 'unknown') {
      return UNKNOWN_CATALOG
    }
    return {
      models: res.models,
      known: true,
      current: () => readOperation.current({ ignoreDeadline: true }),
      ...(res.fastModeSupport ? { fastModeSupport: res.fastModeSupport } : {})
    }
  })()
  cache.set(key, task)
  return task
}

export function savedSpeedOption(
  options: Readonly<Record<string, string>> | undefined,
  mechanism: BotSpeedMechanism
): string | null {
  return options && mechanism !== 'unsupported' ? (options[mechanism] ?? null) : null
}

export function buildHomeChatSpeedView(input: {
  bot: Bot
  mechanism: BotSpeedMechanism
  homeSessionId: string
  homeRecord: AgentSessionConversationView
  homeOptions: AgentSessionOptionsResult | null
}): { view: BotSpeedHomeChatView; capability: BotSpeedCapability } {
  const { bot, mechanism, homeSessionId, homeRecord, homeOptions } = input
  const models = homeOptions?.modelsKnown === false ? [] : (homeOptions?.models ?? [])
  const catalogKnown = homeOptions?.modelsKnown ?? models.length > 0
  const savedModel = homeRecord.options?.model
  const reportedModel = homeOptions?.current.model || undefined
  const catalogDefault = models.find((entry) => entry.isDefault)?.id
  const model = savedModel ?? reportedModel ?? catalogDefault ?? null
  const modelSource = savedModel
    ? 'saved'
    : reportedModel
      ? 'reported'
      : catalogDefault
        ? 'catalog-default'
        : 'none'
  const capability = describeBotSpeedCapability({
    agent: bot.agent,
    mechanism,
    model,
    models,
    catalogKnown,
    fastModeSupport: homeOptions?.fastModeSupport
  })
  const reported =
    mechanism === 'serviceTier'
      ? (homeOptions?.current.serviceTier ?? null)
      : mechanism === 'fastMode' && homeOptions?.current.fastMode !== undefined
        ? String(homeOptions.current.fastMode)
        : null
  const speed = summarizeBotSpeedState({
    agent: bot.agent,
    mechanism,
    saved: savedSpeedOption(homeRecord.options, mechanism),
    reported,
    capability
  })
  return {
    capability,
    view: {
      sessionId: homeSessionId,
      agent: homeRecord.provider,
      model,
      modelSource,
      speed,
      supportedSpeeds: capability.choices,
      catalogKnown: capability.known
    }
  }
}

export async function inspectBotSpeed(
  runtime: OrcaRuntimeService,
  host: StructuredAgentSessionHost | null,
  bot: Bot,
  cache: Map<string, Promise<CatalogSnapshot>>,
  operation: BotSpeedOperation,
  {
    waitForCatalog,
    includeHome = true,
    includeDefault = true
  }: {
    waitForCatalog: boolean
    includeHome?: boolean
    includeDefault?: boolean
  }
): Promise<InspectedBotSpeed> {
  operation.check()
  const mechanism = botSpeedMechanism(bot.agent)
  const store = readAgentSessionRecordStore()
  const running =
    includeHome && bot.chatSessionId ? resolveLineageRunningSession(store, bot.chatSessionId) : null
  const homeRecord = running?.kind === 'here' ? running.record : null
  const homeSessionId = homeRecord?.sessionId ?? null
  const homeMatchesAgent = homeRecord?.provider === bot.agent
  const homeUnavailableReason =
    running?.kind === 'unverifiable'
      ? running.reason
      : running?.kind === 'other-host'
        ? 'The active Home Chat is on another host.'
        : null
  const backgroundModel =
    mechanism === 'unsupported' || !includeDefault
      ? undefined
      : botBackgroundLaunchModel(() => runtime.requireStore().getSettings(), bot)
  const [homeOptions, catalog] = await waitForPromiseWithSignal(
    Promise.all([
      mechanism !== 'unsupported' && host && homeSessionId && homeMatchesAgent
        ? host.readOptions(homeSessionId, {
            readsWithoutModel: true,
            deadline: operation.deadline,
            signal: operation.signal
          })
        : null,
      mechanism === 'unsupported'
        ? UNSUPPORTED_CATALOG
        : !includeDefault
          ? UNKNOWN_CATALOG
          : readBotCatalogSnapshot(
              runtime,
              host,
              bot,
              cache,
              operation,
              backgroundModel,
              waitForCatalog
            )
    ]),
    operation.signal
  )
  operation.check()
  const catalogDefault = catalog.models.find((entry) => entry.isDefault)?.id
  const defaultModel = backgroundModel ?? catalogDefault ?? null
  const defaultModelSource =
    backgroundModel && (bot.launch?.model || bot.launch?.options?.model)
      ? 'bot'
      : backgroundModel
        ? 'agent-default'
        : catalogDefault
          ? 'catalog-default'
          : 'none'
  const defaultCapability = describeBotSpeedCapability({
    agent: bot.agent,
    mechanism,
    model: defaultModel,
    models: catalog.models,
    catalogKnown: catalog.known,
    fastModeSupport: catalog.fastModeSupport
  })
  const defaultSpeed = summarizeBotSpeedState({
    agent: bot.agent,
    mechanism,
    saved: savedSpeedOption(bot.launch?.options, mechanism),
    capability: defaultCapability
  })
  const home =
    homeRecord && homeSessionId && homeMatchesAgent
      ? buildHomeChatSpeedView({ bot, mechanism, homeSessionId, homeRecord, homeOptions })
      : null
  return {
    bot,
    mechanism,
    defaultCapability,
    homeCapability: home?.capability ?? null,
    homeSessionId,
    homeRecord,
    homeMatchesAgent,
    homeOptions,
    homeUnavailableReason,
    backgroundModel,
    defaultCatalogCurrent: catalog.current,
    entry: {
      botId: bot.id,
      name: bot.name,
      agent: bot.agent,
      paused: bot.paused,
      mechanism,
      defaultModel,
      defaultModelSource,
      defaultSpeed,
      supportedSpeeds: defaultCapability.choices,
      catalogKnown: defaultCapability.known,
      unsupportedReason: defaultCapability.unsupportedReason,
      homeChat: home?.view ?? null,
      ...(homeUnavailableReason ? { homeChatUnavailableReason: homeUnavailableReason } : {})
    }
  }
}

export async function runWithBotSpeedCatalog<T>(
  runtime: OrcaRuntimeService,
  operation: BotSpeedOperation,
  work: (host: StructuredAgentSessionHost | null) => Promise<T>
): Promise<T> {
  try {
    operation.check()
    await waitForPromiseWithSignal(runtime.ensureStructuredAgentSessionHost(), operation.signal)
  } catch {
    // Recordless catalogs can still serve bots that have no Home Chat to update.
  }
  return work(getStructuredAgentSessionHost())
}
