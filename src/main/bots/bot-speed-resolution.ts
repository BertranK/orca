import { unpickedFastModeIsOff } from '../../shared/agent-session/options/model-catalog/agent-model-catalog-ownership'
import type { AgentSessionModelOption } from '../../shared/agent-session/options/model-catalog/agent-session-model-option'
import { isFastServiceTier } from '../../shared/agent-session/options/model-catalog/structured-agent-session-discovered-model'
import { STANDARD_SERVICE_TIER } from '../../shared/agent-session/options/reconciliation/structured-agent-session-effective-tier'
import type { AgentSessionFastModeSupport } from '../../shared/agent-session/agent-session-wire'
import { botLaunchFromChoices, type BotLaunch } from '../../shared/bots/bot-launch'
import {
  formatBotSpeedChoices,
  type BotSpeedCapability,
  type BotSpeedChoice,
  type BotSpeedMechanism,
  type BotSpeedRequest,
  type BotSpeedResolution,
  type BotSpeedStateView
} from '../../shared/bots/bot-speed-types'

export * from '../../shared/bots/bot-speed-types'

const STANDARD_CHOICE: BotSpeedChoice = {
  value: STANDARD_SERVICE_TIER,
  label: 'Standard',
  fast: false
}
const FAST_MODE_OFF_CHOICE: BotSpeedChoice = { value: 'false', label: 'Standard', fast: false }
const FAST_MODE_ON_CHOICE: BotSpeedChoice = { value: 'true', label: 'Fast', fast: true }

function isFastTierChoice(choice: Pick<BotSpeedChoice, 'value' | 'label'>): boolean {
  const lower = choice.value.toLowerCase()
  return isFastServiceTier(choice) || lower === 'priority' || lower === 'ultrafast'
}

export function describeBotSpeedCapability(input: {
  agent: string
  mechanism: BotSpeedMechanism
  model: string | null
  models: readonly AgentSessionModelOption[]
  catalogKnown: boolean
  fastModeSupport?: AgentSessionFastModeSupport
}): BotSpeedCapability {
  const { agent, mechanism, model, models, catalogKnown, fastModeSupport } = input
  if (mechanism === 'unsupported') {
    return {
      mechanism,
      known: true,
      choices: [],
      fastTier: null,
      unsupportedReason: `${agent} does not support Fast mode or speed tiers.`
    }
  }
  const matched = model
    ? models.find((entry) => entry.id === model || entry.resolvedModel === model)
    : undefined
  if (mechanism === 'fastMode') {
    if (
      fastModeSupport?.supported === false &&
      fastModeSupport.reason &&
      fastModeSupport.reason !== 'model-not-supported'
    ) {
      return {
        mechanism,
        known: true,
        choices: [FAST_MODE_OFF_CHOICE],
        fastTier: null,
        unsupportedReason: `Fast mode is unavailable for ${agent} (${fastModeSupport.reason}).`
      }
    }
    if (!matched) {
      return {
        mechanism,
        known: false,
        choices: [FAST_MODE_OFF_CHOICE],
        fastTier: null,
        unsupportedReason: model
          ? `Model ${model} was not found in the ${agent} model catalog.`
          : `No model catalog or default model is available for ${agent}.`
      }
    }
    const known = catalogKnown && matched.supportsFastMode !== undefined
    const supported = matched.supportsFastMode === true
    return {
      mechanism,
      known,
      choices: supported ? [FAST_MODE_OFF_CHOICE, FAST_MODE_ON_CHOICE] : [FAST_MODE_OFF_CHOICE],
      fastTier: supported ? 'true' : null,
      unsupportedReason: supported
        ? null
        : known
          ? `Model ${matched.id} does not support Fast mode.`
          : `Fast mode support for model ${matched.id} could not be determined.`
    }
  }
  if (!matched) {
    return {
      mechanism,
      known: false,
      choices: [STANDARD_CHOICE],
      fastTier: null,
      unsupportedReason: model
        ? `Model ${model} was not found in the ${agent} model catalog.`
        : `No model catalog or default model is available for ${agent}.`
    }
  }
  const listed = matched.serviceTiers ?? []
  const known = catalogKnown && matched.serviceTiers !== undefined
  const choices: BotSpeedChoice[] = [
    STANDARD_CHOICE,
    ...listed.map((choice) => ({
      value: choice.value,
      label: choice.label,
      ...(choice.description ? { description: choice.description } : {}),
      fast: isFastTierChoice(choice)
    }))
  ]
  const fastTier =
    listed.find(isFastServiceTier)?.value ??
    listed.find((choice) => choice.value.toLowerCase() === 'priority')?.value ??
    null
  return {
    mechanism,
    known,
    choices,
    fastTier,
    unsupportedReason: fastTier
      ? null
      : known
        ? `Model ${matched.id} does not support Fast mode.`
        : `Speed tiers for model ${matched.id} could not be determined.`
  }
}

export function resolveBotSpeedRequest(
  request: BotSpeedRequest,
  capability: BotSpeedCapability
): BotSpeedResolution {
  if (capability.mechanism === 'unsupported') {
    return { ok: false, reason: capability.unsupportedReason ?? 'Speed settings are unsupported.' }
  }
  const key = capability.mechanism
  if (request.mode === 'inherit') {
    return { ok: true, key, value: null, label: 'Default (inherit)' }
  }
  if (request.mode === 'off') {
    return {
      ok: true,
      key,
      value: key === 'serviceTier' ? STANDARD_SERVICE_TIER : 'false',
      label: 'Standard'
    }
  }
  if (request.mode === 'on') {
    if (!capability.fastTier) {
      return {
        ok: false,
        reason: capability.unsupportedReason ?? 'Fast mode is not supported for this model.'
      }
    }
    const label =
      capability.choices.find((choice) => choice.value === capability.fastTier)?.label ?? 'Fast'
    return { ok: true, key, value: capability.fastTier, label }
  }
  const raw = request.tier.trim()
  if (!raw) {
    return { ok: false, reason: 'Missing speed tier.' }
  }
  const lower = raw.toLowerCase()
  const exact = capability.choices.find(
    (choice) => choice.value.toLowerCase() === lower || choice.label.toLowerCase() === lower
  )
  if (exact) {
    return { ok: true, key, value: exact.value, label: exact.label }
  }
  if (lower === 'off' || lower === 'standard' || lower === 'default') {
    return {
      ok: true,
      key,
      value: key === 'serviceTier' ? STANDARD_SERVICE_TIER : 'false',
      label: 'Standard'
    }
  }
  if ((lower === 'on' || lower === 'fast') && capability.fastTier) {
    const label =
      capability.choices.find((choice) => choice.value === capability.fastTier)?.label ?? 'Fast'
    return { ok: true, key, value: capability.fastTier, label }
  }
  const supported = formatBotSpeedChoices(capability.choices)
  return {
    ok: false,
    reason: capability.known
      ? `Speed "${raw}" is not supported here. Supported speeds: ${supported}.`
      : `${capability.unsupportedReason ?? 'Speed tier cannot be verified without a model catalog.'} Supported now: ${supported}.`
  }
}

function tierLabel(value: string, choices: readonly BotSpeedChoice[]): string {
  const matched = choices.find((choice) => choice.value === value)
  if (matched) {
    return matched.label
  }
  const lower = value.toLowerCase()
  if (lower === STANDARD_SERVICE_TIER || lower === 'false') {
    return 'Standard'
  }
  if (lower === 'priority' || lower === 'fast' || lower === 'true') {
    return 'Fast'
  }
  if (lower === 'ultrafast') {
    return 'Ultrafast'
  }
  return lower === 'flex' ? 'Flex' : value
}

export function summarizeBotSpeedState(input: {
  agent: string
  mechanism: BotSpeedMechanism
  saved: string | null
  reported?: string | null
  capability: BotSpeedCapability
}): BotSpeedStateView {
  const { agent, mechanism, saved, reported = null, capability } = input
  if (mechanism === 'unsupported') {
    return { saved: null, effective: null, label: 'Unsupported', fast: false }
  }
  if (mechanism === 'fastMode') {
    const candidate = saved ?? reported ?? (unpickedFastModeIsOff(agent) ? 'false' : null)
    if (candidate === 'true') {
      if (capability.known && !capability.fastTier && reported !== 'true') {
        return { saved, effective: 'false', label: 'Standard', fast: false }
      }
      return { saved, effective: 'true', label: 'Fast', fast: true }
    }
    if (candidate === 'false') {
      return { saved, effective: 'false', label: 'Standard', fast: false }
    }
    return { saved, effective: null, label: 'Default (unset)', fast: false }
  }
  const candidate = saved ?? reported ?? null
  if (!candidate) {
    return { saved: null, effective: null, label: 'Default (unset)', fast: false }
  }
  const listed = capability.choices.some((choice) => choice.value === candidate)
  const effective =
    !capability.known || listed || candidate === reported ? candidate : STANDARD_SERVICE_TIER
  const label = tierLabel(effective, capability.choices)
  const fast =
    effective !== STANDARD_SERVICE_TIER &&
    (capability.choices.find((choice) => choice.value === effective)?.fast ??
      ['fast', 'priority', 'ultrafast'].includes(effective.toLowerCase()))
  return { saved, effective, label, fast }
}

export function applyBotLaunchSpeedChange(
  launch: BotLaunch | undefined,
  resolution: Extract<BotSpeedResolution, { ok: true }>
): { next: BotLaunch | undefined; changed: boolean } {
  const options: Record<string, string> = { ...launch?.options }
  if (resolution.key === 'serviceTier') {
    delete options.fastMode
  }
  if (resolution.value === null) {
    delete options[resolution.key]
  } else {
    options[resolution.key] = resolution.value
  }
  const next = botLaunchFromChoices({
    ...(launch?.model ? { model: launch.model } : {}),
    options
  })
  return { next, changed: JSON.stringify(launch ?? null) !== JSON.stringify(next ?? null) }
}
