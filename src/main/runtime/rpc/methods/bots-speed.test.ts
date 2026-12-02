import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { AgentSessionModelCatalogResult } from '../../../../shared/agent-session/agent-session-wire'
import { agentSessionConversationView } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { Bot } from '../../../../shared/bot-types'
import { applyBotUpdates } from '../../../../shared/rpc-contract/bots-params'
import { setStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { RpcDispatcher } from '../dispatcher'
import { BOT_SPEED_METHODS } from './bots-speed'

const CODEX_MODELS: AgentSessionModelCatalogResult = {
  origin: 'probe',
  fetchedAt: 1,
  models: [
    {
      id: 'gpt-6.2-sol',
      label: 'GPT-6.2 Sol',
      isDefault: true,
      efforts: [],
      serviceTiers: [
        { value: 'priority', label: 'Fast' },
        { value: 'ultrafast', label: 'Ultrafast' }
      ],
      supportsFastMode: true
    },
    {
      id: 'gpt-6.1-standard',
      label: 'GPT-6.1 Standard',
      isDefault: false,
      efforts: [],
      serviceTiers: [],
      supportsFastMode: false
    }
  ]
}

const CLAUDE_MODELS: AgentSessionModelCatalogResult = {
  origin: 'probe',
  fetchedAt: 1,
  models: [
    { id: 'opus', label: 'Opus', isDefault: false, efforts: [], supportsFastMode: true },
    { id: 'sonnet', label: 'Sonnet', isDefault: true, efforts: [], supportsFastMode: false }
  ]
}

function makeBot(partial: Partial<Bot> & Pick<Bot, 'id' | 'name' | 'agent' | 'folder'>): Bot {
  return {
    hostId: LOCAL_EXECUTION_HOST_ID,
    folderWorkspaceId: partial.folder,
    avatar: null,
    paused: false,
    notifications: { needsPermission: false, taskComplete: true, couldNotFinish: true },
    members: [],
    slack: null,
    linear: null,
    github: null,
    chatSessionId: null,
    createdAt: 1,
    updatedAt: 1,
    ...partial
  }
}

function makeRecord(
  sessionId: string,
  provider: Bot['agent'],
  folder: string,
  options: Record<string, string> = {},
  clearedTo?: string
): AgentSessionRecord {
  return {
    schemaVersion: 2,
    sessionId,
    provider,
    accountHome: {
      variable: provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR',
      path: `/tmp/${folder}`
    },
    location: {
      executionHostId: LOCAL_EXECUTION_HOST_ID,
      wslDistro: null,
      workspaceId: `folder:${folder}`,
      workspaceKind: 'folder'
    },
    providerHandleChain: [],
    lease: {
      sessionId,
      runtimeKind: 'native',
      runtimeFence: 3,
      handoffStage: null,
      provenHandleLinkId: null,
      ownerProcess: null,
      reservedSpawnToken: null,
      leaseDeadlineAt: 0,
      lastRenewedAt: 0,
      handoffOperationId: null,
      claimKeyId: 'test-key',
      claimStatus: 'released',
      unreconciled: false,
      deathEvidence: null
    },
    options,
    ...(clearedTo
      ? {
          conversationCommand: {
            command: 'clear' as const,
            state: 'completed' as const,
            phase: 'committed' as const,
            replacementSessionId: clearedTo,
            operationId: 'op-clear-1',
            callerKey: 'test'
          }
        }
      : {}),
    createdAt: 1,
    updatedAt: 1
  }
}

function createHarness(
  initialBots: Bot[],
  initialRecords: AgentSessionRecord[],
  lookSessions = new Set<string>()
) {
  const bots = new Map(initialBots.map((bot) => [bot.id, bot]))
  const records = new Map(initialRecords.map((rec) => [rec.sessionId, rec]))
  const setOptionCalls: {
    sessionId: string
    key: string
    value: string
    fence: number | null
  }[] = []

  const host = {
    deps: {
      store: {
        getRecord: (id: string) => records.get(id),
        getConversation: (id: string) => {
          const rec = records.get(id)
          return rec ? agentSessionConversationView(rec) : null
        },
        listConversations: () => [...records.values()].map(agentSessionConversationView)
      },
      modelCatalog: {
        read: async ({ agent }: { agent: string }): Promise<AgentSessionModelCatalogResult> =>
          agent === 'codex'
            ? CODEX_MODELS
            : agent === 'claude'
              ? CLAUDE_MODELS
              : { origin: 'unknown' }
      }
    },
    readOptions: async (sessionId: string) => {
      const rec = records.get(sessionId)
      const base = rec?.provider === 'codex' ? CODEX_MODELS : CLAUDE_MODELS
      return {
        models: base.origin === 'unknown' ? [] : base.models,
        current: {
          ...(rec?.options?.model ? { model: rec.options.model } : {}),
          ...(rec?.options?.serviceTier ? { serviceTier: rec.options.serviceTier } : {})
        }
      }
    },
    setOption: vi.fn(
      async (
        _caller: unknown,
        params: {
          envelope: { sessionId: string; expectedRuntimeFence: number | null }
          key: string
          value: string
        }
      ) => {
        const rec = records.get(params.envelope.sessionId)
        if (!rec) {
          return {
            ok: false,
            refusal: { code: 'agent_session_identity_required', message: 'Missing record' }
          }
        }
        setOptionCalls.push({
          sessionId: rec.sessionId,
          key: params.key,
          value: params.value,
          fence: params.envelope.expectedRuntimeFence
        })
        records.set(rec.sessionId, {
          ...rec,
          options: { ...rec.options, [params.key]: params.value }
        })
        return {
          ok: true,
          replayed: false,
          fence: rec.lease.runtimeFence,
          cursor: { epoch: 'e', sequence: 1 },
          value: { key: params.key, value: params.value }
        }
      }
    )
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test harness supplies host members read by bot-speed-host.
  setStructuredAgentSessionHost(host as never)

  const runtimeStub = {
    getRuntimeId: () => 'test-runtime',
    bots: {
      assertEnabled: () => {},
      list: () => [...bots.values()],
      update: async (botId: string, edit: Parameters<OrcaRuntimeService['bots']['update']>[1]) => {
        const current = bots.get(botId)
        if (!current) {
          throw new Error(`Missing test bot ${botId}`)
        }
        const updates = typeof edit === 'function' ? edit(current) : edit
        if (updates === null) {
          return current
        }
        const next = applyBotUpdates(current, updates)
        bots.set(botId, next)
        return next
      }
    },
    lookAround: {
      botOfLook: (sessionId: string) => (lookSessions.has(sessionId) ? 'b1' : null),
      botOfTidyUp: () => null
    },
    ensureStructuredAgentSessionHost: async () => undefined,
    structuredAgentModelCatalog: async () => host.deps.modelCatalog,
    requireStore: () => ({ getSettings: () => ({}) })
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test harness supplies runtime members exercised by bots.speed RPCs.
  const runtime = runtimeStub as unknown as OrcaRuntimeService

  const dispatcher = new RpcDispatcher({ runtime, methods: BOT_SPEED_METHODS })
  const call = (method: string, params?: unknown) =>
    dispatcher.dispatch(
      { id: '1', authToken: 'local', method, params },
      { caller: { kind: 'desktop' } }
    )

  return { bots, records, setOptionCalls, call }
}

beforeEach(() => {
  setAppEnvironment({
    getPath: (name) => `/tmp/orca-bots-speed-${name}`,
    getAppPath: () => '/tmp/orca-bots-speed-app',
    getVersion: () => '0.0.0-test',
    isPackaged: () => false,
    onWillQuit: () => {},
    exit: () => {},
    getAppMetrics: () => []
  })
})

afterEach(() => {
  setStructuredAgentSessionHost(null)
  vi.restoreAllMocks()
})

describe('bots.speed RPC methods', () => {
  it('bulk toggles Codex bots on and off, updates active Home Chats via /clear lineage, and leaves non-Codex bots untouched', async () => {
    const harness = createHarness(
      [
        makeBot({
          id: 'b1',
          name: 'Codex Fast',
          agent: 'codex',
          folder: 'codex-fast',
          chatSessionId: 'orca_session_id:old-home',
          launch: { model: 'gpt-6.2-sol', options: { effort: 'high' } }
        }),
        makeBot({
          id: 'b2',
          name: 'Codex Plain',
          agent: 'codex',
          folder: 'codex-plain',
          launch: { model: 'gpt-6.1-standard' }
        }),
        makeBot({
          id: 'b3',
          name: 'Claude Bot',
          agent: 'claude',
          folder: 'claude-bot',
          launch: { model: 'opus' }
        })
      ],
      [
        makeRecord(
          'orca_session_id:old-home',
          'codex',
          'codex-fast',
          {},
          'orca_session_id:live-home'
        ),
        makeRecord('orca_session_id:live-home', 'codex', 'codex-fast', { model: 'gpt-6.2-sol' })
      ]
    )

    const onRes = await harness.call('bots.speed.set', { agent: 'codex', mode: 'on' })
    expect(onRes.ok).toBe(true)
    if (!onRes.ok) {
      return
    }
    expect(onRes.result).toMatchObject({
      summary: { total: 2, updated: 1, unchanged: 0, skipped: 1, failed: 0 }
    })
    expect(harness.bots.get('b1')?.launch).toEqual({
      model: 'gpt-6.2-sol',
      options: { effort: 'high', serviceTier: 'priority' }
    })
    expect(harness.setOptionCalls).toEqual([
      { sessionId: 'orca_session_id:live-home', key: 'serviceTier', value: 'priority', fence: 3 }
    ])
    expect(harness.bots.get('b3')?.launch).toEqual({ model: 'opus' })

    const listed = await harness.call('bots.speed.list', { all: true })
    expect(listed.ok).toBe(true)
    if (!listed.ok) {
      return
    }
    expect(listed.result).toMatchObject({
      bots: expect.arrayContaining([
        expect.objectContaining({
          botId: 'b1',
          defaultSpeed: expect.objectContaining({ label: 'Fast' }),
          homeChat: expect.objectContaining({
            sessionId: 'orca_session_id:live-home',
            speed: expect.objectContaining({ label: 'Fast' })
          })
        })
      ])
    })

    const offRes = await harness.call('bots.speed.set', { agent: 'codex', mode: 'off' })
    expect(offRes.ok).toBe(true)
    if (!offRes.ok) {
      return
    }
    expect(offRes.result).toMatchObject({
      summary: { total: 2, updated: 2, unchanged: 0, skipped: 0, failed: 0 }
    })
    expect(harness.bots.get('b1')?.launch).toEqual({
      model: 'gpt-6.2-sol',
      options: { effort: 'high', serviceTier: 'default' }
    })
    expect(harness.bots.get('b2')?.launch).toEqual({
      model: 'gpt-6.1-standard',
      options: { serviceTier: 'default' }
    })
  })

  it('rejects single-bot unsupported tiers atomically and rejects bulk requests when every target is skipped', async () => {
    const harness = createHarness(
      [
        makeBot({
          id: 'b1',
          name: 'Codex Plain',
          agent: 'codex',
          folder: 'codex-plain',
          chatSessionId: 'orca_session_id:home-1',
          launch: { model: 'gpt-6.1-standard' }
        })
      ],
      [makeRecord('orca_session_id:home-1', 'codex', 'codex-plain', { model: 'gpt-6.1-standard' })]
    )

    const singleErr = await harness.call('bots.speed.set', { bot: 'Codex Plain', mode: 'on' })
    expect(singleErr.ok).toBe(false)
    expect(harness.setOptionCalls).toHaveLength(0)

    const bulkSkipped = await harness.call('bots.speed.set', {
      agent: 'codex',
      mode: 'tier',
      tier: 'bogus'
    })
    expect(bulkSkipped.ok).toBe(false)

    const emptyAgentList = await harness.call('bots.speed.list', { agent: 'cursor' })
    expect(emptyAgentList.ok).toBe(true)
    if (emptyAgentList.ok) {
      expect(emptyAgentList.result).toEqual({ bots: [] })
    }

    const emptyAgentSet = await harness.call('bots.speed.set', { agent: 'cursor', mode: 'on' })
    expect(emptyAgentSet.ok).toBe(false)
  })

  it('respects default-only and home-only scopes, and refuses look-around callers on set', async () => {
    const harness = createHarness(
      [
        makeBot({
          id: 'b1',
          name: 'Claude Bot',
          agent: 'claude',
          folder: 'claude-bot',
          chatSessionId: 'orca_session_id:claude-home',
          launch: { model: 'opus' }
        })
      ],
      [
        makeRecord('orca_session_id:claude-home', 'claude', 'claude-bot', { model: 'opus' }),
        makeRecord('orca_session_id:look-run', 'claude', 'claude-bot')
      ],
      new Set(['orca_session_id:look-run'])
    )

    const lookRefused = await harness.call('bots.speed.set', {
      callerSessionId: 'orca_session_id:look-run',
      mode: 'on'
    })
    expect(lookRefused).toMatchObject({ ok: false, error: { code: 'invalid_argument' } })

    const lookAllowedList = await harness.call('bots.speed.list', {
      callerSessionId: 'orca_session_id:look-run'
    })
    expect(lookAllowedList.ok).toBe(true)

    const defaultOnly = await harness.call('bots.speed.set', {
      bot: 'Claude Bot',
      mode: 'on',
      scope: 'default-only'
    })
    expect(defaultOnly.ok).toBe(true)
    expect(harness.bots.get('b1')?.launch).toEqual({
      model: 'opus',
      options: { fastMode: 'true' }
    })
    expect(harness.setOptionCalls).toHaveLength(0)

    const homeOnlyOff = await harness.call('bots.speed.set', {
      bot: 'Claude Bot',
      mode: 'off',
      scope: 'home-only'
    })
    expect(homeOnlyOff.ok).toBe(true)
    expect(harness.bots.get('b1')?.launch).toEqual({
      model: 'opus',
      options: { fastMode: 'true' }
    })
    expect(harness.setOptionCalls).toEqual([
      { sessionId: 'orca_session_id:claude-home', key: 'fastMode', value: 'false', fence: 3 }
    ])
  })
})
