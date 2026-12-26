# T3 work during a shared voice call

## Decision

Use an ordinary T3 run on the existing voice thread when the Codex backend
explicitly requests work. Keep realtime audio and normal conversation direct.
A call still has one persistent T3 bootstrap thread. Speech adds no work
thread or turn by itself.

The installed Linux x64 package comes from the
[T3 0.1.17 release](https://github.com/pingdotgg/t3code/releases/tag/v0.1.17),
tagged at `7d83e0cad934e53da313b1e4e410695d9706669d`.
The Voice wrapper connects after the initial OK turn completes. The
[caller check](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/mcp/threadAccess.ts#L278-L303)
requires an unarchived owner with the same provider instance and a live
run or recognized background subagent. Reads have different requirements.
[Delegation](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/mcp/OrchestratorMcpService.ts#L3359-L3373)
also needs a parent run and root node. [Batch creation](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/mcp/OrchestratorMcpService.ts#L3776-L3790)
requires an active run. Unarchiving cannot supply either.

Recognizing a media session as an active caller could save a dispatch.
It would require a T3 server contract for ownership, lineage, expiry,
peer forwarding and interruption. Changing only the liveness predicate
would leave the run checks unsatisfied. The on-demand approach uses the
existing scheduler, approvals, tool scopes and link ceilings. Its cost
is an extra routing step on requests that need work.

## Lifecycle

1. A new or recovered shared session negotiates `voiceTurns` with the
   matching provider wrapper. Both ends require the existing full-access
   configuration. The wrapper is installed separately from the companion.
   The standalone tool catalogue is unchanged.
2. [Codex 0.177.4 routes incoming handoffs before emitting the notification](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/realtime_conversation.rs#L2250-L2266).
   The wrapper requires a live V3 handoff, the native routing turn's
   zero-argument `voice_request_t3_turn` tool call and successful completion
   of that turn. Speech, a handoff alone, history and interrupted routing
   turns cannot issue a request. Concurrent ambiguous inputs fail closed.
3. The socket carries only a single-use request ID for work. The companion
   checks the project and T3 thread, then reads the current run, provider
   and pending request records. It sends an opaque message on that same
   thread with a stable command ID. The wrapper checks the call nonce,
   native thread, policy and outstanding ID before supplying the current
   batch to T3's real `turn/start`. No permission or target comes from
   socket arguments. The start must be acknowledged within 55 seconds.
4. Codex uses T3's own MCP tools to select authorized projects, models,
   chats and linked environments. It can launch, send, delegate, wait
   and read results. Codex returns answers via its existing realtime
   output path. T3 can wake its own thread for a delegated result.
5. Closing the socket, hanging up or losing the call disarms new requests.
   The wrapper interrupts the identified native turn, including a late
   start acknowledgement. The companion requests cancellation or interruption
   only for the run associated with its message. Server cancellation is
   asynchronous and best effort on transport loss. Existing independent
   chats and T3-owned background tasks retain their own lifecycle. A new
   media connection cannot reuse the previous request.

## Shared Codex capabilities

The voice instructions route even a short operation requiring a tool through
the same T3 turn. The tool set comes from the shared Codex installation,
provider, project and account. A skill, app, MCP server or Brain route still
needs to be present and authorized. No new integration is installed by a call.
Full-access socket sessions fail closed if Codex cannot start or quota is
insufficient, even when a standalone API engine could be used.

The work instructions leave `runtimeMode` unset for local launches and
delegations unless a narrower mode is requested. T3 [inherits the caller's
mode](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/mcp/delegatedTaskModes.ts#L34-L75)
within provider limits. A peer can apply a lower ceiling or project defaults.
Existing threads keep their mode. The shared provider applies its tool defaults
on new Voice project user threads only. Cold resumes and other projects use
their own effective settings. No pending human request is answered by Voice.
[Managed network decisions](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts#L7030-L7056)
and [requests that require a person](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts#L7248-L7290)
can still interrupt work. Full access applies to every paired caller on this
instance, including write operations.

## Parallel work and spoken results

The phone can stay out of sight. Both the speech model and Codex receive
instructions to lead with a self-contained spoken result, summarize visuals
and describe any unavoidable on-screen step. A requested file keeps its
original format.

One T3 parent turn coordinates independent background tasks. The work
instructions ask Codex to start them with `delegate_task` in async mode,
track each task, thread and run, and identify results by name as they arrive.
Corrections, dependencies and conflicting edits must be handled in order.
The model decides which tasks are independent. The wrapper never splits a
transcript into commands or chooses an environment on the caller's behalf.

Before dispatch, distinct live requests can share one ordered batch. Each
new handoff invalidates the previous routing decision until Codex requests
work again. A repeated tool call cannot authorize a new input. While a
second routing turn completes, the wrapper can hold one validated T3 start
within the existing deadline. Native routing boundaries stay private so
T3 cannot mistake them for the start of its pending run. An interrupted or
unconfirmed batch is discarded as a whole. During an active work turn,
[Codex delivers new input directly](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/session/realtime_handoff.rs#L241-L270).
The wrapper never replays that input.

A T3 result notification can wait up to 55 seconds for routing to finish.
Its input remains separate from the pending voice batch. A pure notification
continues after hangup. If it receives live speech as a new handoff, the
wrapper targets that turn for interruption on hangup. During shutdown a
late handoff can only trigger this interruption for a confirmed, unfinished
turn. It cannot grant authority or dispatch more work. If the new input
could change a batch awaiting dispatch behind the notification, the wrapper
drops that batch and asks the caller to restate it. The launcher allows up
to one second for the same running T3 run to publish its idle state, then
revalidates ownership before sending once.

The wrapper bounds new work input at 4096 characters after trimming. It
rejects an oversized request without truncating it. Its per-call duplicate
tracking accepts 256 distinct handoff IDs, including unconfirmed ones.
The next distinct ID closes the call. Ordinary speech, repeated IDs and
tool calls within a task do not consume those slots. These are local
limits. The history excerpt for a recovered call has its own separate cap.
The wrapper tells both models about the limits and sends spoken warnings
with 10, 1 and 0 handoffs left. An oversized batch gets a specific spoken
explanation without quoting any of the request.
After a matching start acknowledgement, this call uses the configured task
silence limit (default 20 minutes). Completion restores the ordinary silence
rule (default 3 minutes unless a followed task is running). The warning and
device revocation checks remain active.

## Verification and limits

From `companion/`, run `npm run lint && npm run typecheck && npm test && npm run build`.
With the 0.1.17 binary installed, run
`T3_BIN="$(command -v t3)" T3_VERSION=0.1.17 npm run test:integration`.
The [work test](../../companion/test/integration/voiceWork.integration.test.ts)
uses two disposable T3 servers, real MCP checks and a fixture replacing
Codex. Only a separate test operator sets up the link. It checks refusal
before dispatch, model selection, duplicate launch, send, wait, result
readback, delegation, linked operations, an unknown environment, the
peer's access ceiling and refusals after interruption. It also checks
the modes of the voice thread, new local chat, delegated thread and peer,
and the sandbox and approval policy forwarded on local work.

The local checks passed 680 companion unit tests, 12 integration tests
and 52 provider and sidecar tests. The parallel test holds two delegated
children at separate barriers until
T3 reports both running under the same active parent. It releases them in
reverse order and verifies each answer against its own thread and run.
The integration run measured 950 ms from the request to T3's running event
and 524 ms from abort to its interrupted event. A separate local exercise
connected the actual wrapper and companion to a disposable server with a
synthetic Codex endpoint. For 101 ordinary socket round trips from
`speak` to a fixture transcript, the median was 1.46 ms and p95 was
1.88 ms. Only the bootstrap thread existed. With a second synthetic
routing turn injected immediately before forwarding T3's start, both
requests reached the same work turn and the fixture answered in 771 ms.
These sample timings exclude real speech and model latency.

The installed Codex app-server accepted the extra dynamic tool in an
isolated thread without a model call. Live recognition, routing decisions,
spoken result delivery, device recovery and end-to-end voice latency still
need a phone test. Check a greeting, a new chat, a follow-up, a delegated
result and a hangup during work. Verify the selected model and peer on T3.
If the wrapper and companion differ, start a fresh call on matching versions.
Never retry an uncertain mutation without checking T3 for the result.
