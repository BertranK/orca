import type { AgentSessionModelCatalogResult } from '../../shared/agent-session/agent-session-wire'
import type { AgentSessionOptionsResult } from '../../shared/agent-session/options/protocol/agent-session-options-result'
import type { AgentSessionConversationView } from '../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { Bot } from '../../shared/bot-types'
import {
  describeBotSpeedCapability,
  summarizeBotSpeedState,
  type BotSpeedCapability,
  type BotSpeedHomeChatView,
  type BotSpeedMechanism,
  type BotSpeedStatusEntry
} from './bot-speed-resolution'
import { structuredLaunchSeedOptions } from '../../shared/native-chat/input/session-options/native-chat-session-option-defaults'
import { AGENT_MODEL_CATALOG_PICKER_WAIT_MS } from '../native-chat/agent-model-catalog/agent-model-catalog-listing-waiters'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  readAgentSessionRecordStore,
  resolveLineageRunningSession
} from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { botHomeFolder } from './bot-home'
import { botSpeedMechanism } from './bot-speed-target'

export type CatalogSnapshot = {
  models: AgentSessionOptionsResult['models']
  known: boolean
  fastModeSupport?: AgentSessionOptionsResult['fastModeSupport']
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
  models: AgentSessionOptionsResult['models']
  catalogKnown: boolean
  fastModeSupport?: AgentSessionOptionsResult['fastModeSupport']
}

async function readBotCatalogSnapshot(
  runtime: OrcaRuntimeService,
  host: StructuredAgentSessionHost | null,
  bot: Bot,
  cache: Map<string, Promise<CatalogSnapshot>>,
  deadline: number,
  waitForCatalog: boolean
): Promise<CatalogSnapshot> {
  const workspacePath = botHomeFolder(bot)
  const key = `${bot.agent}\0${workspacePath}`
  const existing = cache.get(key)
  if (existing) {
    return existing
  }
  const task = (async (): Promise<CatalogSnapshot> => {
    const catalog =
      host?.deps.modelCatalog ?? (await runtime.structuredAgentModelCatalog().catch(() => null))
    if (!catalog) {
      return { models: [], known: false }
    }
    const readSafe = (
      opts: Partial<Parameters<typeof catalog.read>[0]>
    ): Promise<AgentSessionModelCatalogResult> =>
      catalog.read({ agent: bot.agent, ...opts }).catch(() => ({ origin: 'unknown' }))
    let res = await readSafe({ workspacePath, savedOnly: true })
    if (res.origin === 'unknown' && waitForCatalog) {
      res = await readSafe({ workspacePath, waitForListing: true, deadline })
    }
    if (res.origin === 'unknown') {
      res = await readSafe({ savedOnly: true })
    }
    if (res.origin === 'unknown') {
      return { models: [], known: false }
    }
    return {
      models: res.models,
      known: true,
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
  catalog: CatalogSnapshot
}): { view: BotSpeedHomeChatView; capability: BotSpeedCapability } {
  const { bot, mechanism, homeSessionId, homeRecord, homeOptions, catalog } = input
  const models =
    homeOptions?.models.length && homeOptions.modelsKnown !== false
      ? homeOptions.models
      : catalog.models.length > 0
        ? catalog.models
        : (homeOptions?.models ?? [])
  const catalogKnown =
    (homeOptions?.models.length && homeOptions.modelsKnown !== false) || catalog.known
  const fastModeSupport = homeOptions?.fastModeSupport ?? catalog.fastModeSupport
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
    fastModeSupport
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
  deadline: number,
  waitForCatalog: boolean
): Promise<InspectedBotSpeed> {
  const mechanism = botSpeedMechanism(bot.agent)
  const store = readAgentSessionRecordStore()
  const running = bot.chatSessionId ? resolveLineageRunningSession(store, bot.chatSessionId) : null
  const homeRecord = running?.kind === 'here' ? running.record : null
  const homeSessionId = homeRecord?.sessionId ?? null
  const homeMatchesAgent = homeRecord?.provider === bot.agent
  const homeOptions =
    mechanism !== 'unsupported' && host && homeSessionId && homeMatchesAgent
      ? await host.readOptions(homeSessionId, { readsWithoutModel: true }).catch(() => null)
      : null
  const catalog =
    mechanism === 'unsupported'
      ? { models: [], known: true }
      : homeOptions?.models.length && homeOptions.modelsKnown !== false
        ? {
            models: homeOptions.models,
            known: true,
            ...(homeOptions.fastModeSupport ? { fastModeSupport: homeOptions.fastModeSupport } : {})
          }
        : await readBotCatalogSnapshot(runtime, host, bot, cache, deadline, waitForCatalog)
  let settings: ReturnType<OrcaRuntimeService['requireStore']> extends {
    getSettings: () => infer S
  }
    ? S | undefined
    : never
  try {
    settings = runtime.requireStore().getSettings()
  } catch {
    settings = undefined
  }
  const seedModel = structuredLaunchSeedOptions(settings, bot.agent)?.model
  const catalogDefault = catalog.models.find((entry) => entry.isDefault)?.id
  const defaultModel = bot.launch?.model ?? seedModel ?? catalogDefault ?? null
  const defaultModelSource = bot.launch?.model
    ? 'bot'
    : seedModel
      ? 'chat-default'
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
      ? buildHomeChatSpeedView({ bot, mechanism, homeSessionId, homeRecord, homeOptions, catalog })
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
    models: catalog.models,
    catalogKnown: catalog.known,
    fastModeSupport: catalog.fastModeSupport,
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
      homeChat: home?.view ?? null
    }
  }
}

export async function runWithBotSpeedCatalog<T>(
  runtime: OrcaRuntimeService,
  work: (host: StructuredAgentSessionHost | null, deadline: number) => Promise<T>
): Promise<T> {
  await runtime.ensureStructuredAgentSessionHost().catch(() => undefined)
  return work(getStructuredAgentSessionHost(), Date.now() + AGENT_MODEL_CATALOG_PICKER_WAIT_MS)
}
