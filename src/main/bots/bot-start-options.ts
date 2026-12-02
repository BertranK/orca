// The model and options a bot's new conversation starts on.
import type { Bot } from '../../shared/bot-types'
import { botLaunchSeedOptions } from '../../shared/bots/bot-launch'
import { explicitStructuredLaunchSeedOptions } from '../../shared/native-chat/input/session-options/native-chat-session-option-defaults'
import { supportedStructuredSeedOptions } from '../runtime/agent-session/installation/structured-agent-runtime-metadata'

type LaunchSettings = Parameters<typeof explicitStructuredLaunchSeedOptions>[0]

/**
 * The bot's own launch comes first. A conversation the owner opens keeps the chat defaults otherwise.
 * Background work (Look around, tidy-up, an automation's new conversation) never reads the model
 * remembered from the owner's last chat pick: without the bot's own model it takes the owner's
 * explicit default for the agent (Settings > Agents), else the agent's own default. A launch that
 * sets only options keeps them over that default.
 */
export function botStartOptions(
  settings: () => LaunchSettings,
  bot: Pick<Bot, 'agent' | 'launch'>,
  background: boolean
): Record<string, string> {
  const own = botLaunchSeedOptions(bot.launch)
  if (!background || own?.model) {
    return own ?? {}
  }
  return { ...explicitStructuredLaunchSeedOptions(settings(), bot.agent), ...own }
}

export function botBackgroundLaunchModel(
  settings: () => LaunchSettings,
  bot: Bot
): string | undefined {
  return supportedStructuredSeedOptions(bot.agent, botStartOptions(settings, bot, true)).model
}

export function inheritedManualBotSpeed(
  options: Readonly<Record<string, string>>
): 'serviceTier' | 'fastMode' | undefined {
  if (options.model) {
    return undefined
  }
  if (options.serviceTier !== undefined) {
    return 'serviceTier'
  }
  return options.fastMode === undefined ? undefined : 'fastMode'
}
