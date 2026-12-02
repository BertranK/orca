import type { Bot } from '../../../../shared/bot-types'
import { savedSpeedOption } from '../../../bots/bot-speed-catalog'
import { summarizeBotSpeedState } from '../../../bots/bot-speed-resolution'
import {
  BOT_SPEED_RPC_TIMEOUT_MS,
  type BotSpeedStatusEntry,
  type BotSpeedFailure,
  type BotSpeedRequest,
  type BotSpeedSetOutcomeEntry
} from '../../../../shared/bots/bot-speed-types'
import { errorMessage } from '../../../../shared/errors/error-message'
import { BotSpeedList, BotSpeedSet } from '../../../../shared/rpc-contract/bots-speed-params'
import {
  applyBotSpeedChange,
  botSpeedMechanism,
  inspectBotSpeed,
  resolveSpeedTargetBots,
  runWithBotSpeedCatalog,
  type BotSpeedOperation,
  type CatalogSnapshot
} from '../../../bots/bot-speed-host'
import { defineMethod, InvalidArgumentError } from '../core'

async function withBotSpeedDeadline<T>(
  disconnect: AbortSignal | undefined,
  work: (operation: BotSpeedOperation) => Promise<T>
): Promise<T> {
  const deadline = Date.now() + BOT_SPEED_RPC_TIMEOUT_MS
  const timeout = new AbortController()
  const expired = new Error('Bot speed request timed out.')
  const timer = setTimeout(() => timeout.abort(expired), BOT_SPEED_RPC_TIMEOUT_MS)
  const signal = disconnect ? AbortSignal.any([disconnect, timeout.signal]) : timeout.signal
  try {
    return await work({
      signal,
      deadline,
      check: () => {
        if (Date.now() >= deadline) {
          timeout.abort(expired)
        }
        signal.throwIfAborted()
      }
    })
  } finally {
    clearTimeout(timer)
  }
}

function botSpeedFailure(bot: Bot, error: unknown): BotSpeedSetOutcomeEntry {
  const mechanism = botSpeedMechanism(bot.agent)
  return {
    botId: bot.id,
    name: bot.name,
    agent: bot.agent,
    status: 'failed',
    reason: errorMessage(error),
    defaultChanged: false,
    homeChatChanged: false,
    defaultSpeed: summarizeBotSpeedState({
      agent: bot.agent,
      mechanism,
      saved: savedSpeedOption(bot.launch?.options, mechanism),
      capability: { mechanism, choices: [], known: false, fastTier: null, unsupportedReason: null }
    }),
    homeChat: null
  }
}

function toSpeedRequest(params: {
  mode: 'on' | 'off' | 'tier' | 'inherit'
  tier?: string
}): BotSpeedRequest {
  return params.mode === 'tier' ? { mode: 'tier', tier: params.tier ?? '' } : { mode: params.mode }
}

export const BOT_SPEED_METHODS = [
  defineMethod({
    name: 'bots.speed.list',
    permission: 'workspace',
    params: BotSpeedList,
    handler: async (params, context) => {
      const { runtime } = context
      runtime.bots.assertEnabled()
      const { bots } = resolveSpeedTargetBots(runtime, params, context.pairedDeviceId, false)
      if (bots.length === 0) {
        return { bots: [] }
      }
      const cache = new Map<string, Promise<CatalogSnapshot>>()
      const inspected = await withBotSpeedDeadline(context.signal, (operation) =>
        runWithBotSpeedCatalog(runtime, operation, (host) =>
          Promise.allSettled(
            bots.map((bot) =>
              inspectBotSpeed(runtime, host, bot, cache, operation, { waitForCatalog: true })
            )
          )
        )
      )
      const entries: BotSpeedStatusEntry[] = []
      const failures: BotSpeedFailure[] = []
      for (const [index, item] of inspected.entries()) {
        if (item.status === 'fulfilled') {
          entries.push(item.value.entry)
        } else {
          const bot = bots[index]!
          failures.push({
            botId: bot.id,
            name: bot.name,
            agent: bot.agent,
            reason: errorMessage(item.reason)
          })
        }
      }
      return { bots: entries, ...(failures.length ? { failures } : {}) }
    }
  }),
  defineMethod({
    name: 'bots.speed.set',
    permission: 'workspace',
    params: BotSpeedSet,
    handler: async (params, context) => {
      const { runtime } = context
      runtime.bots.assertEnabled()
      const caller = context.pairedDeviceId === undefined ? params.callerSessionId : undefined
      if (caller && runtime.lookAround?.botOfLook(caller)) {
        throw new InvalidArgumentError('Looking around can only read.')
      }
      const { bots, singleTarget } = resolveSpeedTargetBots(
        runtime,
        params,
        context.pairedDeviceId,
        true
      )
      const request = toSpeedRequest(params)
      const scope = params.scope ?? 'both'
      const waitForCatalog = params.mode === 'on' || params.mode === 'tier'
      const cache = new Map<string, Promise<CatalogSnapshot>>()
      const results = await withBotSpeedDeadline(context.signal, (operation) =>
        runWithBotSpeedCatalog(runtime, operation, async (host) => {
          const includeHome = scope !== 'default-only' && request.mode !== 'inherit'
          const inspected = bots.map(async (bot) => {
            try {
              return {
                ok: true,
                bot,
                item: await inspectBotSpeed(runtime, host, bot, cache, operation, {
                  waitForCatalog,
                  includeHome,
                  includeDefault: scope !== 'home-only'
                })
              } as const
            } catch (error) {
              return { ok: false, bot, failure: botSpeedFailure(bot, error) } as const
            }
          })
          const out: BotSpeedSetOutcomeEntry[] = []
          // Start catalog reads together; consume each independently and serialize mutations.
          for (const pending of inspected) {
            const inspectedBot = await pending
            try {
              out.push(
                inspectedBot.ok
                  ? await applyBotSpeedChange(
                      runtime,
                      host,
                      inspectedBot.item,
                      request,
                      scope,
                      operation
                    )
                  : inspectedBot.failure
              )
            } catch (error) {
              out.push(botSpeedFailure(inspectedBot.bot, error))
            }
          }
          return out
        })
      )
      const summary = {
        total: results.length,
        updated: results.filter((row) => row.status === 'updated').length,
        unchanged: results.filter((row) => row.status === 'unchanged').length,
        skipped: results.filter((row) => row.status === 'skipped').length,
        failed: results.filter((row) => row.status === 'failed').length
      }
      if (singleTarget && summary.skipped === 1 && summary.total === 1) {
        throw new InvalidArgumentError(results[0]?.reason ?? 'Cannot update bot speed.')
      }
      if (
        summary.updated === 0 &&
        summary.unchanged === 0 &&
        summary.failed === 0 &&
        summary.skipped > 0
      ) {
        const reasons = [...new Set(results.map((row) => row.reason).filter(Boolean))].join(' ')
        throw new InvalidArgumentError(`No matching bots could be updated. ${reasons}`.trim())
      }
      return { results, summary }
    }
  })
]
