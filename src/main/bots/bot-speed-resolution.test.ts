import { describe, expect, it } from 'vitest'
import {
  applyBotLaunchSpeedChange,
  describeBotSpeedCapability,
  resolveBotSpeedRequest,
  summarizeBotSpeedState
} from './bot-speed-resolution'

const CODEX_MODELS = [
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

const CLAUDE_MODELS = [
  {
    id: 'opus',
    label: 'Opus',
    isDefault: false,
    efforts: [],
    supportsFastMode: true
  },
  {
    id: 'sonnet',
    label: 'Sonnet',
    isDefault: true,
    efforts: [],
    supportsFastMode: false
  }
]

describe('bot-speed', () => {
  it('resolves Codex on, off, and listed multi-tiers while refusing unlisted tiers', () => {
    const cap = describeBotSpeedCapability({
      agent: 'codex',
      mechanism: 'serviceTier',
      model: 'gpt-6.2-sol',
      models: CODEX_MODELS,
      catalogKnown: true
    })
    expect(cap.known).toBe(true)
    expect(cap.fastTier).toBe('priority')

    expect(resolveBotSpeedRequest({ mode: 'on' }, cap)).toEqual({
      ok: true,
      key: 'serviceTier',
      value: 'priority',
      label: 'Fast'
    })
    expect(resolveBotSpeedRequest({ mode: 'tier', tier: 'ultrafast' }, cap)).toEqual({
      ok: true,
      key: 'serviceTier',
      value: 'ultrafast',
      label: 'Ultrafast'
    })
    expect(resolveBotSpeedRequest({ mode: 'off' }, cap)).toEqual({
      ok: true,
      key: 'serviceTier',
      value: 'default',
      label: 'Standard'
    })

    const unlisted = resolveBotSpeedRequest({ mode: 'tier', tier: 'flex' }, cap)
    expect(unlisted.ok).toBe(false)
    if (!unlisted.ok) {
      expect(unlisted.reason).toContain('priority')
      expect(unlisted.reason).toContain('ultrafast')
    }
  })

  it('supports legacy Codex catalogs that advertise fast instead of priority', () => {
    const cap = describeBotSpeedCapability({
      agent: 'codex',
      mechanism: 'serviceTier',
      model: 'gpt-5.6-sol',
      models: [
        {
          id: 'gpt-5.6-sol',
          label: 'GPT-5.6 Sol',
          isDefault: true,
          efforts: [],
          serviceTiers: [{ value: 'fast', label: 'Fast' }]
        }
      ],
      catalogKnown: true
    })
    expect(resolveBotSpeedRequest({ mode: 'on' }, cap)).toEqual({
      ok: true,
      key: 'serviceTier',
      value: 'fast',
      label: 'Fast'
    })
  })

  it('allows --off when Codex model lists no fast tiers or catalog is unknown, but refuses --on', () => {
    const noFast = describeBotSpeedCapability({
      agent: 'codex',
      mechanism: 'serviceTier',
      model: 'gpt-6.1-standard',
      models: CODEX_MODELS,
      catalogKnown: true
    })
    expect(resolveBotSpeedRequest({ mode: 'off' }, noFast)).toEqual({
      ok: true,
      key: 'serviceTier',
      value: 'default',
      label: 'Standard'
    })
    expect(resolveBotSpeedRequest({ mode: 'on' }, noFast)).toMatchObject({ ok: false })

    const unknown = describeBotSpeedCapability({
      agent: 'codex',
      mechanism: 'serviceTier',
      model: null,
      models: [],
      catalogKnown: false
    })
    expect(resolveBotSpeedRequest({ mode: 'off' }, unknown)).toEqual({
      ok: true,
      key: 'serviceTier',
      value: 'default',
      label: 'Standard'
    })
    expect(resolveBotSpeedRequest({ mode: 'on' }, unknown)).toMatchObject({ ok: false })
  })

  it('validates Claude fastMode by model support and rejects unknown tiers or unsupported agents', () => {
    const opus = describeBotSpeedCapability({
      agent: 'claude',
      mechanism: 'fastMode',
      model: 'opus',
      models: CLAUDE_MODELS,
      catalogKnown: true
    })
    expect(resolveBotSpeedRequest({ mode: 'on' }, opus)).toEqual({
      ok: true,
      key: 'fastMode',
      value: 'true',
      label: 'Fast'
    })
    expect(resolveBotSpeedRequest({ mode: 'off' }, opus)).toEqual({
      ok: true,
      key: 'fastMode',
      value: 'false',
      label: 'Standard'
    })
    expect(resolveBotSpeedRequest({ mode: 'tier', tier: 'ultrafast' }, opus)).toMatchObject({
      ok: false
    })

    const sonnet = describeBotSpeedCapability({
      agent: 'claude',
      mechanism: 'fastMode',
      model: 'sonnet',
      models: CLAUDE_MODELS,
      catalogKnown: true
    })
    expect(resolveBotSpeedRequest({ mode: 'on' }, sonnet)).toMatchObject({ ok: false })

    const opencode = describeBotSpeedCapability({
      agent: 'opencode',
      mechanism: 'unsupported',
      model: null,
      models: [],
      catalogKnown: true
    })
    expect(resolveBotSpeedRequest({ mode: 'on' }, opencode)).toMatchObject({ ok: false })
    expect(resolveBotSpeedRequest({ mode: 'off' }, opencode)).toMatchObject({ ok: false })
  })

  it('summarizes reported flex as non-fast and falls back unlisted saved tiers to Standard', () => {
    const sol = describeBotSpeedCapability({
      agent: 'codex',
      mechanism: 'serviceTier',
      model: 'gpt-6.2-sol',
      models: CODEX_MODELS,
      catalogKnown: true
    })
    expect(
      summarizeBotSpeedState({
        agent: 'codex',
        mechanism: 'serviceTier',
        saved: null,
        reported: 'flex',
        capability: sol
      })
    ).toEqual({ saved: null, effective: 'flex', label: 'Flex', fast: false })

    expect(
      summarizeBotSpeedState({
        agent: 'codex',
        mechanism: 'serviceTier',
        saved: 'priority',
        capability: sol
      })
    ).toEqual({ saved: 'priority', effective: 'priority', label: 'Fast', fast: true })

    const standardOnly = describeBotSpeedCapability({
      agent: 'codex',
      mechanism: 'serviceTier',
      model: 'gpt-6.1-standard',
      models: CODEX_MODELS,
      catalogKnown: true
    })
    expect(
      summarizeBotSpeedState({
        agent: 'codex',
        mechanism: 'serviceTier',
        saved: 'ultrafast',
        capability: standardOnly
      })
    ).toEqual({ saved: 'ultrafast', effective: 'default', label: 'Standard', fast: false })
  })

  it('preserves model and effort in bot.launch, strips stale fastMode on Codex, and clears on inherit', () => {
    const first = applyBotLaunchSpeedChange(
      { model: 'gpt-6.2-sol', options: { effort: 'high', fastMode: 'true' } },
      { ok: true, key: 'serviceTier', value: 'priority', label: 'Fast' }
    )
    expect(first).toEqual({
      changed: true,
      next: { model: 'gpt-6.2-sol', options: { effort: 'high', serviceTier: 'priority' } }
    })

    const inherited = applyBotLaunchSpeedChange(
      { options: { serviceTier: 'priority' } },
      { ok: true, key: 'serviceTier', value: null, label: 'Default (inherit)' }
    )
    expect(inherited).toEqual({ changed: true, next: undefined })
  })
})
