import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ORCA_AGENT_SESSION_ID_ENV } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import { normalizeCommandPositionals, parseArgs, validateCommandAndFlags } from '../arguments/args'
import { RuntimeClientError } from '../runtime/connection/types'
import type { HandlerContext } from '../dispatch/dispatch'
import { COMMAND_SPECS } from '../specs'
import { BOT_SPEED_HANDLERS } from './bot-speed'

const COMMAND_PATHS = COMMAND_SPECS.map((spec) => spec.path)

function parseValidated(argv: string[]) {
  const parsed = normalizeCommandPositionals(
    COMMAND_SPECS,
    parseArgs(argv, COMMAND_PATHS, COMMAND_SPECS)
  )
  validateCommandAndFlags(COMMAND_SPECS, parsed)
  return parsed
}

function makeClient(
  callImpl: (method: string, params?: unknown) => Promise<unknown>
): HandlerContext['client'] {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bot speed handlers only invoke client.call.
  return { call: callImpl } as unknown as HandlerContext['client']
}

beforeEach(() => {
  vi.stubEnv(ORCA_AGENT_SESSION_ID_ENV, 'orca_session_id:caller-1')
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  process.exitCode = undefined
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('orca bot speed CLI parsing and dispatch', () => {
  it('treats --on and --off as boolean switches on bot speed set without consuming adjacent tokens', () => {
    const parsedOn = parseValidated(['bot', 'speed', 'set', '--on', '--agent', 'codex', '--json'])
    expect(parsedOn.commandPath).toEqual(['bot', 'speed', 'set'])
    expect(parsedOn.flags.get('on')).toBe(true)
    expect(parsedOn.flags.get('agent')).toBe('codex')
    expect(parsedOn.flags.get('json')).toBe(true)

    const parsedOff = parseValidated([
      'bot',
      'speed',
      'set',
      '--agent',
      'codex',
      '--off',
      '--default-only'
    ])
    expect(parsedOff.flags.get('off')).toBe(true)
    expect(parsedOff.flags.get('default-only')).toBe(true)

    expect(() => parseValidated(['bot', 'speed', '--on'])).toThrow(/Unknown flag --on/)
  })

  it('forwards validated bots.speed.set RPC payloads', async () => {
    const calls: { method: string; params: unknown }[] = []
    const client = makeClient(async (method, params) => {
      calls.push({ method, params })
      return {
        result: {
          results: [
            {
              botId: 'b1',
              name: 'Scout',
              agent: 'codex',
              status: 'updated',
              defaultChanged: true,
              homeChatChanged: false,
              defaultSpeed: { saved: 'priority', effective: 'priority', label: 'Fast', fast: true },
              homeChat: null
            }
          ],
          summary: { total: 1, updated: 1, unchanged: 0, skipped: 0, failed: 0 }
        }
      }
    })
    const parsed = parseValidated([
      'bot',
      'speed',
      'set',
      '--agent',
      'codex',
      '--on',
      '--default-only',
      '--json'
    ])
    await BOT_SPEED_HANDLERS['bot speed set']({
      flags: parsed.flags,
      client,
      cwd: '/',
      json: true,
      rawArgs: []
    })
    expect(calls).toEqual([
      {
        method: 'bots.speed.set',
        params: {
          callerSessionId: 'orca_session_id:caller-1',
          agent: 'codex',
          mode: 'on',
          scope: 'default-only'
        }
      }
    ])
    expect(process.exitCode).toBeUndefined()
  })

  it('rejects conflicting targets, conflicting modes, missing modes, invalid agents, and --inherit --home-only before RPC', async () => {
    let called = false
    const client = makeClient(async () => {
      called = true
      return { result: { bots: [] } }
    })
    const runSet = (flags: Map<string, string | boolean>) =>
      BOT_SPEED_HANDLERS['bot speed set']({
        flags,
        client,
        cwd: '/',
        json: false,
        rawArgs: []
      })

    await expect(
      runSet(
        new Map<string, string | boolean>([
          ['bot', 'a'],
          ['agent', 'codex'],
          ['on', true]
        ])
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    await expect(
      runSet(
        new Map<string, string | boolean>([
          ['all', true],
          ['on', true],
          ['off', true]
        ])
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    await expect(runSet(new Map<string, string | boolean>([['all', true]]))).rejects.toMatchObject({
      code: 'invalid_argument'
    })
    await expect(
      runSet(
        new Map<string, string | boolean>([
          ['agent', 'gpt'],
          ['on', true]
        ])
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    await expect(
      runSet(
        new Map<string, string | boolean>([
          ['all', true],
          ['inherit', true],
          ['home-only', true]
        ])
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    expect(called).toBe(false)
  })

  it('maps method_not_found to incompatible_runtime and sets exitCode=1 on partial runtime failure', async () => {
    const oldHost = makeClient(async () => {
      throw new RuntimeClientError('method_not_found', 'Unknown method bots.speed.list')
    })
    await expect(
      BOT_SPEED_HANDLERS['bot speed']({
        flags: new Map(),
        client: oldHost,
        cwd: '/',
        json: true,
        rawArgs: []
      })
    ).rejects.toMatchObject({ code: 'incompatible_runtime' })

    const partialFailure = makeClient(async () => ({
      result: {
        results: [
          {
            botId: 'b1',
            name: 'Scout',
            agent: 'codex',
            status: 'failed',
            defaultChanged: true,
            homeChatChanged: false,
            reason: 'Home Chat unavailable',
            defaultSpeed: { saved: 'priority', effective: 'priority', label: 'Fast', fast: true },
            homeChat: null
          }
        ],
        summary: { total: 1, updated: 0, unchanged: 0, skipped: 0, failed: 1 }
      }
    }))
    await BOT_SPEED_HANDLERS['bot speed set']({
      flags: new Map<string, string | boolean>([
        ['all', true],
        ['on', true]
      ]),
      client: partialFailure,
      cwd: '/',
      json: true,
      rawArgs: []
    })
    expect(process.exitCode).toBe(1)
  })
})
