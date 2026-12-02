export type BotSpeedMechanism = 'serviceTier' | 'fastMode' | 'unsupported'
export type BotSpeedScope = 'both' | 'default-only' | 'home-only'

export type BotSpeedRequest =
  | { mode: 'on' }
  | { mode: 'off' }
  | { mode: 'inherit' }
  | { mode: 'tier'; tier: string }

export type BotSpeedChoice = {
  value: string
  label: string
  description?: string
  fast?: boolean
}

export function formatBotSpeedChoices(choices: readonly BotSpeedChoice[]): string {
  return choices
    .map((choice) =>
      choice.label.toLowerCase() === choice.value.toLowerCase()
        ? choice.value
        : `${choice.value} (${choice.label})`
    )
    .join(', ')
}

export type BotSpeedCapability = {
  mechanism: BotSpeedMechanism
  known: boolean
  choices: BotSpeedChoice[]
  fastTier: string | null
  unsupportedReason: string | null
}

export type BotSpeedResolution =
  | { ok: true; key: 'serviceTier' | 'fastMode'; value: string | null; label: string }
  | { ok: false; reason: string }

export type BotSpeedStateView = {
  saved: string | null
  effective: string | null
  label: string
  fast: boolean
}

export type BotSpeedHomeChatView = {
  sessionId: string
  agent: string
  model: string | null
  modelSource: 'saved' | 'catalog-default' | 'reported' | 'none'
  speed: BotSpeedStateView
  supportedSpeeds: BotSpeedChoice[]
  catalogKnown: boolean
}

export type BotSpeedStatusEntry = {
  botId: string
  name: string
  agent: string
  paused: boolean
  mechanism: BotSpeedMechanism
  defaultModel: string | null
  defaultModelSource: 'bot' | 'chat-default' | 'catalog-default' | 'none'
  defaultSpeed: BotSpeedStateView
  supportedSpeeds: BotSpeedChoice[]
  catalogKnown: boolean
  unsupportedReason: string | null
  homeChat: BotSpeedHomeChatView | null
}

export type BotSpeedSetOutcomeEntry = {
  botId: string
  name: string
  agent: string
  status: 'updated' | 'unchanged' | 'skipped' | 'failed'
  defaultChanged: boolean
  homeChatChanged: boolean
  homeChatSkippedReason?: string
  reason?: string
  defaultSpeed: BotSpeedStateView
  homeChat: BotSpeedHomeChatView | null
}

export type BotSpeedListResult = { bots: BotSpeedStatusEntry[] }

export type BotSpeedSetResult = {
  results: BotSpeedSetOutcomeEntry[]
  summary: {
    total: number
    updated: number
    unchanged: number
    skipped: number
    failed: number
  }
}
