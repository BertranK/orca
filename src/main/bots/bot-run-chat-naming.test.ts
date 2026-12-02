import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeTestBot } from '../../shared/bots/bot.test-fixture'
import {
  createRestTestRig,
  type RestTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-rest-test-rig.test-fixture'
import {
  HOST_TEST_LOCATION,
  HOST_TEST_NOW
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { createStructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { createStructuredChatNamingHandler } from '../native-chat/structured-chat-naming'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OWNER_ACTS_FOR } from '../../shared/bots/bot-acts-for'
import { runtimeBotAutomationSessions } from './bot-automation-sessions'
import { startBotSession } from './bot-chat-session'
import { structuredLaunchSeedOptions } from '../../shared/native-chat/input/session-options/native-chat-session-option-defaults'
import type { AgentModelCatalogService } from '../native-chat/agent-model-catalog/agent-model-catalog-service-contract'
import {
  HOME,
  harness as catalogHarness,
  listing
} from '../native-chat/agent-model-catalog/agent-model-catalog-account-list-test-support'
import { resolveHiddenProbeCwd } from '../lib/hidden-probe-cwd'

let rig: RestTestRig | undefined

// A bot's start mints its operation id on the clock the rig's host admits it by.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: HOST_TEST_NOW })
})

afterEach(async () => {
  vi.useRealTimers()
  setStructuredAgentSessionHost(null)
  await rig?.dispose()
  rig = undefined
})

const bot = makeTestBot({ agent: 'codex' })

/** The real chat host and automatic naming; the model call, the agent and the workspace lookup are stood in. */
async function bots(
  getSettings: () => Parameters<typeof structuredLaunchSeedOptions>[0] = () => ({}),
  modelCatalog?: AgentModelCatalogService
) {
  const generated: string[] = []
  const naming = createStructuredChatNamingHandler({
    getStore: () => rig?.store ?? null,
    getSettings: () => ({}),
    readFirstPrompt: (id, startedAt) => rig!.host.namingPrompt(id, startedAt),
    readJournalFirstPrompt: (id) => rig!.host.namingPrompt(id),
    workerTaskTitle: () => null,
    generate: async (record) => {
      generated.push(record.sessionId)
      return { name: 'Generated title' }
    },
    onNamed: () => {},
    logger: createStructuredAgentSessionLogger()
  })
  const running = await createRestTestRig({
    onSessionStatusChanged: naming,
    conversationNaming: naming,
    modelCatalog
  })
  rig = running
  setStructuredAgentSessionHost(running.host)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a bot conversation's start reads only these
  const runtime = {
    ensureStructuredAgentSessionHost: async () => {},
    requireStore: () => ({ getSettings }),
    resolveStructuredAgentCatalogWorkspacePath: async () => '/project-a',
    publishStructuredAgentSessionTab: async () => {},
    getOrchestrationDb: () => ({ recordBotConversationActsFor: () => {} }),
    resolveStructuredAgentSessionCreateIntent: async ({
      envelope
    }: {
      envelope: { sessionId: string }
    }) => ({
      envelope,
      location: HOST_TEST_LOCATION,
      provider: 'codex',
      agent: 'codex',
      accountHome: HOME,
      options: structuredLaunchSeedOptions(getSettings(), 'codex'),
      runtimeKind: 'native'
    })
  } as unknown as OrcaRuntimeService
  return { generated, running, runtime }
}

it('spends no title call on a run that is given its name, and still names a chat that is not', async () => {
  const { generated, running, runtime } = await bots()
  const run = await runtimeBotAutomationSessions(runtime).startConversation(bot, {
    text: 'Look around: find what is waiting on your owner',
    title: 'Look around',
    actsFor: { actsFor: [...OWNER_ACTS_FOR] }
  })
  const chat = await startBotSession(runtime, bot, {
    background: true,
    message: { text: 'Plan the release', clientMessageId: randomUUID() }
  })

  await vi.waitFor(() =>
    expect(running.store.getRecord(chat)?.conversationName).toBe('Generated title')
  )
  // Naming is decided on a chat's first working status, so the run had its chance.
  await vi.waitFor(() =>
    expect(running.statusEvents).toContainEqual({
      type: 'status',
      session: expect.objectContaining({ sessionId: run.sessionId, status: 'working' })
    })
  )
  expect(generated).toEqual([chat])
  expect(running.store.getRecord(run.sessionId)).toMatchObject({
    conversationName: 'Look around',
    conversationNameSource: 'user'
  })
})

it('keeps the remembered tier when a manual bot chat cannot use the bot override', async () => {
  const catalog = catalogHarness()
  const seed = listing(['gpt-fast', 'gpt-plain'])
  catalog.byFolder[resolveHiddenProbeCwd()] = {
    ...seed,
    models: seed.models.map((model) => ({
      ...model,
      serviceTiers: model.id === 'gpt-fast' ? [{ value: 'priority', label: 'Fast' }] : []
    }))
  }
  await catalog.service.read({ agent: 'codex', workspacePath: '/project-a', waitForListing: true })
  // The create already pinned HOME. A later active-account selection must not choose its catalog.
  catalog.resolveAccountHome.mockResolvedValue({ variable: 'CODEX_HOME', path: '/other-account' })

  let rememberedModel = 'gpt-plain'
  let valuesByModel: Record<string, { serviceTier: string }> = {}
  const { running, runtime } = await bots(
    () => ({
      nativeChatSessionOptions: { codex: { model: rememberedModel, valuesByModel } }
    }),
    catalog.service
  )
  const scout = { ...bot, launch: { options: { serviceTier: 'priority' } } }

  const plain = await startBotSession(runtime, scout)
  expect(running.store.getRecord(plain)?.options).toEqual({ model: 'gpt-plain' })

  valuesByModel = {
    'gpt-plain': { serviceTier: 'default' },
    'gpt-fast': { serviceTier: 'default' }
  }
  const remembered = await startBotSession(runtime, scout)
  expect(running.store.getRecord(remembered)?.options).toEqual({
    model: 'gpt-plain',
    serviceTier: 'default'
  })

  rememberedModel = 'gpt-fast'
  const fast = await startBotSession(runtime, scout)
  expect(running.store.getRecord(fast)?.options).toEqual({
    model: 'gpt-fast',
    serviceTier: 'priority'
  })

  rememberedModel = 'gpt-plain'
  const background = await startBotSession(runtime, scout, { background: true })
  expect(running.store.getRecord(background)?.options).toEqual({ serviceTier: 'priority' })
  expect(scout.launch.options.serviceTier).toBe('priority')
})
