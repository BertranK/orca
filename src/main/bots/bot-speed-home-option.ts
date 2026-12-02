import { computeAgentSessionPayloadFingerprint } from '../../shared/agent-session/lifecycle/operations/agent-session-mutation-envelope'
import { mintAgentSessionOperationId } from '../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'

export async function applyHomeChatSpeedOption(
  host: StructuredAgentSessionHost,
  sessionId: string,
  key: 'serviceTier' | 'fastMode',
  value: string,
  beforeWrite: () => void
): Promise<void> {
  const payloadFingerprint = computeAgentSessionPayloadFingerprint({
    method: 'agentSession.setOption',
    sessionId,
    fields: { key, value }
  })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    beforeWrite()
    const expectedRuntimeFence =
      host.deps.store.getRecord?.(sessionId)?.lease.runtimeFence ??
      readAgentSessionRecordStore()?.getRecord(sessionId)?.currentFence ??
      null
    const outcome = await host.setOption(
      { callerKey: 'cli:bot-speed', readsOptionsWithoutModel: true },
      {
        envelope: {
          sessionId,
          clientOperationId: mintAgentSessionOperationId(Date.now()),
          expectedRuntimeFence,
          payloadFingerprint
        },
        key,
        value
      },
      beforeWrite
    )
    if (outcome.ok) {
      return
    }
    if (attempt === 0 && outcome.refusal.code === 'agent_session_checkpoint_stale') {
      continue
    }
    throw new Error(outcome.refusal.message)
  }
}
