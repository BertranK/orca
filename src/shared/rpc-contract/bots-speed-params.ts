import * as z from 'zod'
import { BOT_AGENTS } from '../bot-types'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { OptionalBoolean, OptionalString } from './rpc-param-primitives'

export const BOT_SPEED_MODES = ['on', 'off', 'tier', 'inherit'] as const
export const BOT_SPEED_SCOPES = ['both', 'default-only', 'home-only'] as const

const botSpeedTargetFields = () => ({
  bot: OptionalString,
  agent: z.enum(BOT_AGENTS).optional(),
  all: OptionalBoolean,
  callerSessionId: OptionalString
})

function hasSingleTarget(params: { bot?: string; agent?: string; all?: boolean }): boolean {
  const count =
    (params.bot !== undefined ? 1 : 0) +
    (params.agent !== undefined ? 1 : 0) +
    (params.all === true ? 1 : 0)
  return count <= 1
}

/** `bots.speed.list`: read saved default and active Home Chat speed per matching bot. */
export const BotSpeedList = lazyZodSchema(() =>
  z
    .object(botSpeedTargetFields())
    .strict()
    .refine(hasSingleTarget, 'Pass only one of bot, agent, or all.')
)

/** `bots.speed.set`: change saved default and/or active Home Chat speed for matching bots. */
export const BotSpeedSet = lazyZodSchema(() =>
  z
    .object({
      ...botSpeedTargetFields(),
      mode: z.enum(BOT_SPEED_MODES),
      tier: z.string().trim().min(1).max(64).optional(),
      scope: z.enum(BOT_SPEED_SCOPES).optional()
    })
    .strict()
    .refine(hasSingleTarget, 'Pass only one of bot, agent, or all.')
    .refine((params) => params.mode !== 'tier' || Boolean(params.tier), {
      message: 'Missing tier when mode is tier.',
      path: ['tier']
    })
    .refine((params) => !(params.mode === 'inherit' && params.scope === 'home-only'), {
      message: 'Home Chat speed cannot be cleared with inherit; use off or default-only.',
      path: ['scope']
    })
)

export type BotSpeedListParams = z.infer<typeof BotSpeedList>
export type BotSpeedSetParams = z.infer<typeof BotSpeedSet>
