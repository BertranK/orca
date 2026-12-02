import type {
  BotSpeedRequest,
  BotSpeedSetOutcomeEntry
} from '../../../../shared/bots/bot-speed-types'
import { BotSpeedList, BotSpeedSet } from '../../../../shared/rpc-contract/bots-speed-params'
import {
  applyBotSpeedChange,
  inspectBotSpeed,
  resolveSpeedTargetBots,
  runWithBotSpeedCatalog,
  type CatalogSnapshot
} from '../../../bots/bot-speed-host'
import { defineMethod, InvalidArgumentError } from '../core'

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
      const inspected = await runWithBotSpeedCatalog(runtime, (host, deadline) =>
        Promise.all(bots.map((bot) => inspectBotSpeed(runtime, host, bot, cache, deadline, true)))
      )
      return { bots: inspected.map((item) => item.entry) }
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
      const results = await runWithBotSpeedCatalog(runtime, async (host, deadline) => {
        const inspected = await Promise.all(
          bots.map((bot) => inspectBotSpeed(runtime, host, bot, cache, deadline, waitForCatalog))
        )
        const out: BotSpeedSetOutcomeEntry[] = []
        for (const item of inspected) {
          out.push(await applyBotSpeedChange(runtime, host, item, request, scope))
        }
        return out
      })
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
