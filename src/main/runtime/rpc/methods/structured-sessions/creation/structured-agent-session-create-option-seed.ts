import type { AgentSessionAttachParams } from '../../../../../native-chat/agent-session-wire/acquisition/structured-agent-session-attach'
import type { StructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { AGENT_MODEL_CATALOG_PICKER_WAIT_MS } from '../../../../../native-chat/agent-model-catalog/agent-model-catalog-listing-waiters'
import { describeBotSpeedCapability } from '../../../../../bots/bot-speed-resolution'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import { waitForPromiseWithSignal } from '../../../../../../shared/concurrency/abort-signal-reason'
import { STANDARD_SERVICE_TIER } from '../../../../../../shared/agent-session/options/reconciliation/structured-agent-session-effective-tier'
import { AGENT_CHAT_PERMISSION_MODE_OPTION_ID } from '../../../../../../shared/agent-launch/permissions/agent-chat-permission-mode-option-id'
import { seededPermissionMode } from '../../../../../../shared/native-chat/input/session-options/native-chat-session-option-defaults'

type BotSpeedKey = 'serviceTier' | 'fastMode'
type StructuredCreateOptionOverrides = {
  optionsMode?: 'replace-model-selection'
  options?: Readonly<Record<string, string>>
  inheritedBotSpeed?: BotSpeedKey
}

type CreateCatalogScope = {
  host: StructuredAgentSessionHost
  runtime: OrcaRuntimeService
  worktree: string
  resolved: AgentSessionAttachParams & { hostLaunchDirectory?: string }
}

export async function structuredCreateOptionSeed(
  args: StructuredCreateOptionOverrides & Pick<CreateCatalogScope, 'runtime' | 'worktree'>,
  resolved: CreateCatalogScope['resolved'],
  host: StructuredAgentSessionHost,
  atRest: boolean
): Promise<Readonly<Record<string, string>> | undefined> {
  if (!args.options) {
    return resolved.options
  }
  // Explicit model replacement keeps the chat's own permission default.
  const overlays = atRest
    ? args.optionsMode !== 'replace-model-selection'
    : Object.keys(args.options).every((id) => id === AGENT_CHAT_PERMISSION_MODE_OPTION_ID)
  const seed = overlays ? resolved.options : seededPermissionMode(resolved.options)
  const picked = { ...seed, ...args.options }
  return args.inheritedBotSpeed
    ? compatibleManualBotSpeed(args.inheritedBotSpeed, picked, seed?.[args.inheritedBotSpeed], {
        runtime: args.runtime,
        worktree: args.worktree,
        resolved,
        host
      })
    : picked
}

/** A bot speed picked for background work may not run with the manual chat's remembered model. */
async function compatibleManualBotSpeed(
  key: BotSpeedKey,
  options: Readonly<Record<string, string>>,
  seedSpeed: string | undefined,
  input: CreateCatalogScope
): Promise<Readonly<Record<string, string>>> {
  const model = options.model
  const speed = options[key]
  if (
    !model ||
    speed === undefined ||
    speed === (key === 'serviceTier' ? STANDARD_SERVICE_TIER : 'false')
  ) {
    return options
  }
  const { host, runtime, worktree, resolved } = input
  const catalog = host.deps.modelCatalog
  const signal = AbortSignal.timeout(AGENT_MODEL_CATALOG_PICKER_WAIT_MS)
  const deadline = Date.now() + AGENT_MODEL_CATALOG_PICKER_WAIT_MS
  const read = async () => {
    if (!catalog) {
      return null
    }
    const workspacePath =
      resolved.hostLaunchDirectory ??
      (await runtime.resolveStructuredAgentCatalogWorkspacePath(worktree))
    signal.throwIfAborted()
    return workspacePath
      ? catalog.prepareSaved({
          agent: resolved.agent,
          workspacePath,
          selectedModel: model,
          launchAccountHome: resolved.accountHome,
          deadline,
          signal
        })
      : null
  }
  const listing = await waitForPromiseWithSignal(read(), signal).catch(() => null)
  if (listing && listing.origin !== 'unknown') {
    const capability = describeBotSpeedCapability({
      agent: resolved.agent,
      mechanism: key,
      model,
      models: listing.models,
      catalogKnown: true,
      fastModeSupport: listing.fastModeSupport
    })
    if (capability.choices.some((choice) => choice.value === speed)) {
      return options
    }
  }
  if (seedSpeed !== undefined) {
    return { ...options, [key]: seedSpeed }
  }
  const { [key]: _incompatibleSpeed, ...compatible } = options
  return compatible
}
