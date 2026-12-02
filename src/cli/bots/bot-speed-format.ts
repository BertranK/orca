import {
  formatBotSpeedChoices,
  type BotSpeedListResult,
  type BotSpeedSetResult
} from '../../shared/bots/bot-speed-types'

export function formatBotSpeedList(result: BotSpeedListResult): string {
  if (result.bots.length === 0 && !result.failures?.length) {
    return 'No bots.'
  }
  const entries = result.bots.map((bot) => {
    const model = bot.defaultModel ? `${bot.defaultModel} (${bot.defaultModelSource})` : 'not set'
    const lines = [
      `${bot.name} (${bot.agent}${bot.paused ? ', paused' : ''})  id: ${bot.botId}`,
      `  Default speed: ${bot.defaultSpeed.label}  (model: ${model})`
    ]
    if (bot.homeChat) {
      const homeModel = bot.homeChat.model ?? 'unset'
      lines.push(
        `  Home Chat:     ${bot.homeChat.speed.label}  (model: ${homeModel}, session: ${bot.homeChat.sessionId})`
      )
    } else {
      lines.push(`  Home Chat:     ${bot.homeChatUnavailableReason ?? 'none'}`)
    }
    if (bot.mechanism === 'unsupported') {
      lines.push(`  Supported:     unsupported (${bot.unsupportedReason ?? 'not available'})`)
    } else {
      const prefix = bot.catalogKnown ? '' : 'unverified; '
      lines.push(`  Supported:     ${prefix}${formatBotSpeedChoices(bot.supportedSpeeds)}`)
    }
    return lines.join('\n')
  })
  const failures =
    result.failures?.map((bot) => `${bot.name} (${bot.agent}): failed — ${bot.reason}`) ?? []
  return [...entries, ...failures].join('\n\n')
}

export function formatBotSpeedSetResult(result: BotSpeedSetResult): string {
  const lines = result.results.map((entry) => {
    const scopeParts = [
      entry.defaultChanged ? `default -> ${entry.defaultSpeed.label}` : null,
      entry.homeChatChanged && entry.homeChat
        ? `home -> ${entry.homeChat.speed.label}`
        : entry.homeChatSkippedReason
          ? `home skipped (${entry.homeChatSkippedReason})`
          : null
    ].filter((part): part is string => part !== null)
    const detail =
      entry.status === 'failed'
        ? [
            entry.reason ?? entry.status,
            ...scopeParts,
            ...(entry.rollbackError ? [`default rollback failed (${entry.rollbackError})`] : []),
            ...(entry.uncertainScopes?.map(
              (scope) => `${scope === 'default' ? 'default' : 'Home Chat'} outcome unknown`
            ) ?? [])
          ].join('; ')
        : entry.status === 'skipped'
          ? (entry.reason ?? entry.status)
          : scopeParts.length > 0
            ? scopeParts.join(', ')
            : `already ${entry.defaultSpeed.label}`
    return `${entry.name} (${entry.agent}): ${entry.status} — ${detail}`
  })
  const { updated, unchanged, skipped, failed } = result.summary
  lines.push(
    '',
    `Summary: ${updated} updated, ${unchanged} unchanged, ${skipped} skipped, ${failed} failed.`
  )
  return lines.join('\n')
}
