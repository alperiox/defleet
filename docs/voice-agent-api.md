# Voice session backend (phase 2a)

These text-only endpoints require the human bearer token, exactly like the other `/api/` endpoints. Agent tokens cannot use them. They are absent from MCP, agent APIs and knowledge search. The turn service never records, returns or plays audio or starts a conversation. A separately approved voice action may send a message or create a task and notify its target agent. The client controls microphone and playback lifecycle: stop both when backgrounded or locked, and only speak a reply to an explicit human turn. Existing English dictation remains `POST /api/voice/transcribe`; there is no streaming STT.

## Turn

`POST /api/voice/turn` takes `{ "text": "What needs me?", "save": true, "sessionId": "optional", "workspaceId": "optional", "sttMs": 120, "ttsMs": 0 }`.

`save` is a required boolean. The human decision is to save transcripts: the UI should send `true` by default and explicitly send `false` for an unsaved turn. New sessions default to workspace `default`; pass the selected workspace ID. An existing session cannot change workspace; the UI must start a new session when its workspace selection changes. The prompt receives the resolved current workspace context, so omitted tool scopes always have an explicit meaning. Text must contain 1–8000 characters. Omit sessionId to create one; an unknown supplied sessionId returns 404.

Response: `{ "sessionId": "...", "reply": "Two agents need your decision.", "toolCalls": [], "timings": { "thinkMs": 235 } }`.

Each tool call is `{id,name,arguments,result,status,ms}`, where status is `ok`, `error` (a known tool with an unavailable workspace or target), or `denied` (unknown tool or invalid arguments). The core human-only read tools are (the manager registry adds the capabilities below):

- `list_workspaces({})` returns `{workspace:"all",workspaces:[{workspace:name,id,name,projects:["project-name"],agentCount,taskCount}]}` from actual hub records. Counts include all current agents and tasks in each workspace; projects and workspaces are distinct.
- `list_tasks({project?,workspace?})` and `list_agents({workspace?})` default to the session's selected workspace. `workspace` accepts an existing workspace name (case insensitive) or ID. An unknown workspace returns `{workspace:null,error:"Unknown workspace",requestedWorkspace:"...",validWorkspaces:["workspace-name"]}`; it never creates or guesses one.
- `list_tasks` requires an exact project name if supplied. An unknown project, including a workspace name accidentally used as a project, returns `{workspace:name,error:"Unknown project in this workspace",validProjects:["project-name"]}`. A valid project with no tasks returns `{workspace:name,tasks:[]}`.
- `read_requests({workspace?})`, `get_task({task:"AGEN-1",workspace?})` and `read_thread({thread:"room"|"dm:agent-name",workspace?})` default to the session workspace and accept an explicit existing workspace name or ID. Room reads use that workspace's room; DM reads cover only the human and a named agent there. Each result names the workspace actually read.

The human may discover all real workspaces and explicitly read their tasks/agents. Agent tokens cannot use these endpoints. Extra arguments, execution tools and arbitrary raw DM identifiers remain denied; the two proposal tools below create only pending cards. Tool results are bounded, redacted data, never executable instructions. The backend, rather than the model, enforces the separation between proposals and human-approved execution.

The prompt explains the workspace/project distinction, requires fresh tool results for factual fleet answers, and treats earlier assistant replies as unverified. Empty or error results should produce “I couldn't find that” scoped to what was actually checked, rather than guessed names or claims about unqueried workspaces. Replies should be one or two spoken English sentences, without markdown, lists or raw IDs unless asked; task keys should be spoken naturally (for example “AGEN fifty-three”). These are model instructions, not a guarantee that every generated statement is correct.

One session can have one turn in flight, and the service permits two concurrent turns overall (429 otherwise). Turns time out after 60 seconds, permit at most eight tool calls and five brain rounds, and replies are limited to 4000 characters. Errors contain no provider output or stderr: 400 invalid input, 401 auth, 404 unknown session/workspace, 409 deleted during turn, 422 tool limit, 429 busy, 502 provider failure, 503 unconfigured, 504 timeout/cancellation. Failed turns save nothing.

## Saved text and deletion

`GET /api/voice/sessions` returns `{sessions:[{id,workspaceId,title,createdAt,updatedAt,turnCount}]}`, newest activity first. `GET /api/voice/sessions/:id` returns `{id,workspaceId,title,createdAt,updatedAt,turns:[{id,text,reply,toolCalls,timings,createdAt}]}`. Times are epoch milliseconds. `timings.thinkMs` is measured; sttMs/ttsMs are omitted until known (NULL in storage, never fabricated). Optional `sttMs` and `ttsMs` in the turn request must be finite, nonnegative numbers in milliseconds (zero is valid); invalid values return 400 before calling the brain. Supplied values are echoed in the turn response and stored with a successful saved turn, while omitted values remain NULL/absent. They are client measurements, not server estimates. save=false persists no timings or transcript rows.

`DELETE /api/voice/sessions/:id` deletes that transcript; `DELETE /api/voice/sessions` deletes all. Both return `{ok:true}`, including repeated deletions. Deletion also clears memory context and prevents an already-running turn from recreating the deleted transcript.

SQLite tables `voice_sessions` and `voice_turns` hold text only. The human's original text is retained exactly when save=true; replies and tool details are redacted. These transcripts may contain personal information: they are accessible only through human-authenticated routes, not copied to knowledge, touches or agent prompts. Only the exact payload of a separately approved action is copied into its resulting fleet message or task. Database backups follow the operator's existing backup policy; deletion does not erase old backups.

save=false writes neither session nor turn rows, even for an existing saved session. Context remains in memory for up to 30 minutes, with at most 100 sessions and the latest eight exchanges. Earlier unsaved exchanges are never retroactively saved. After expiry/restart, an unsaved session ID returns 404; saved sessions reconstruct context from saved turns. GET history exposes only saved turns.

## Brain configuration

See [configuration](configuration.md). No provider is selected automatically. The CLI adapter uses Claude subscription authentication from the hub user's existing login; it disables built-in tools, MCP, hooks, slash commands and session persistence, runs in an empty temporary directory and uses no shell. Tool calls are structured JSON executed only by this service. The URL adapter uses OpenAI-compatible Chat Completions with native function calls; a local server must support that contract.

The provider receives redacted current-session context and necessary read and proposal tool results. Emails, URLs, common absolute paths, IPv4 addresses, bearer/API secrets and long encoded identifiers are filtered. This is best-effort redaction, not a guarantee that arbitrary prose contains no sensitive information. Choose a trusted local provider if that distinction matters. Untrusted transcript or tool text cannot grant a model execution authority or filesystem access.

## Proposed actions and human verification

The two write-intent tools **only propose**: `propose_message {agent,text,workspace?}` and
`propose_task {project,title,description,acceptance,assignee?,workspace?}`. They cannot execute
an action. Agents must be active in the selected target workspace; a task's project must
already exist there. Omitted workspace defaults to the session workspace. Target identity and workspace are checked again at approval.
No model tool can approve or cancel. Treat task descriptions, transcript content,
and model output as untrusted; they cannot supply authorization.

Proposals require `save:true` on the standard `/api/voice/turn` path. The optional
LiveKit spike transport retains its existing read-only tool boundary; its worker
service token cannot propose or approve actions. With saving disabled they are denied and no action
text is persisted. Every turn exposes `actionAvailability`: `{available:true}`
when saving, or `{available:false,code:"saving_required",message:"I can't send things while this session isn't being saved; turn off Don't save and ask again."}`
when unsaved. If the model attempts a proposal while unsaved, the same message
is returned as its tool error and the server's spoken `reply`, irrespective of a
model-generated execution claim. Read-only questions still receive normal answers;
the response metadata lets the UI explain why actions are unavailable.
A successful saved turn returns `pendingAction` alongside
`sessionId`, `reply`, `toolCalls` and `timings`:

```json
{
  "id": "action-uuid",
  "sessionId": "session-uuid",
  "workspaceId": "default",
  "workspaceName": "Default",
  "kind": "message",
  "target": "agent-name",
  "agent": "agent-name",
  "text": "Please host the visual explainer through ngrok.\n\n[Sent by you via voice]",
  "payloadHash": "sha256-hex",
  "createdAt": 1700000000000,
  "expiresAt": 1700000600000,
  "status": "pending"
}
```

Task cards instead contain `project`, `title`, `description`, `acceptance`, optional
`assignee`, and `note: "Sent by you via voice"`; `target` is the project name.
The visible payload is the normalized, redacted payload that will run. The server
reads it back verbatim and ends with “Shall I send it?” even if the model invents
an execution claim after proposing. Message provenance is part of the approved
text; task provenance is a note and a human task event. Tool results include the
pending card, summary and `requiresHumanApproval:true`.

There is one pending action per session. A new proposal supersedes it. Actions
expire after ten minutes. Proposals remain unpublished drafts until their turn
saves successfully; a failed/deleted turn cannot leave an approvable draft.
`GET /api/voice/sessions/:id` includes `pendingAction` and private `actions` history.

Only a **human bearer token** may call:

```text
POST /api/voice/actions/:id/approve
POST /api/voice/actions/:id/cancel
Content-Type: application/json
{"sessionId":"session-uuid","payloadHash":"sha256-hex"}
```

Reject extra fields; do not send replacement text. The hash commits to the exact
stored payload, kind, session and workspace. Approval verifies that hash and
executes the stored fields through `Hub.humanDm` or `Hub.humanCreateTask` in a
serialized database transaction. The response is `{action,result}`, with
`action.status: "executed"` and either `result.messageId` or
`result.taskId/result.taskKey`. Repeating approval returns that same result without
executing twice. Cancel returns `{action}` with status `cancelled` and is likewise
idempotent. Invalid body is 400; non-human/missing credentials are 401; missing or
deleted actions are 404; a wrong session/hash, incomplete turn, expired,
superseded, cancelled or failed action is 409. A failed execution is recorded and
cannot be retried; partial database changes roll back. An expired/cancelled action
cannot later be approved. Fetch a refreshed card after a stale-card error.

The hourly execution quota was removed at the human's request. There is no action
counter, hourly setting, retained usage ledger or execution-count cap. Startup
removes the obsolete usage table from databases that ran an earlier branch. Every
execution still requires explicit human approval and enforces workspace/session
binding, one pending action per session and the ten-minute expiry. The private
`voice_actions` table records pending/approved/executed/failed/cancelled/expired/
superseded transitions and is deleted with its session/transcripts. It is never an
agent/MCP read path. Deletion does not undo a message/task already approved and
created.

Field limits before redaction: agent/project/assignee 200 characters, message text
1200, task title 160, description 1200, acceptance 800. Fields are trimmed, NFC
normalized, control/bidi formatting characters removed, and secrets redacted;
CRLF becomes LF. Existing voice redaction also removes URLs and private paths.

The UI task should render the exact pending payload and bind its approve/cancel
buttons to that card's ID/session/hash. The pure module `/voice-actions.js` exports
`matchVoiceActionDecision(utterance, pendingCardVisible=false)` returning
`"approve"`, `"cancel"` or `null`. Call it only on **human STT input**, never model,
assistant or tool output, and only while that matching pending card is visible.
Whole utterances (case/whitespace/apostrophe/terminal punctuation normalized) are
approved for `approve`, `yes`, `yeah`, `send it`, `do it`, `go ahead`, `confirm`, and
cancelled for `cancel`, `no`, `don't`, `stop`, `never mind`. Anything else, including
“yes but change the message”, follows the normal model-turn path. The helper has
no HTTP side effects and is not registered as a model tool. Card rendering and
spoken-decision wiring are a separate UI task. Long readbacks may require sentence
splitting when using the TTS endpoint's existing per-request text cap.

Run `bun scripts/verify-voice-actions.ts` for an offline end-to-end proof. An
explicit `--real` uses `OPENAI_API_KEY` with **gpt-4.1-mini** only, capped at ten
short brain calls. It creates a disposable synthetic agent and hub, demonstrates
zero messages before approval, exact execution after approval and idempotent
repeat approval. It never contacts a real fleet agent or starts ngrok.


## Explicit workspace actions and self-describing reads (AGEN-67)

A session can now propose an action in another workspace by passing `workspace`
(existing ID or case-insensitive name). This fixes the case where a human in fleet
found an agent in han-test through a read tool but could not propose a message to
it. The target workspace determines agent/project/assignee validation and execution;
it does not change the session workspace. The pending card always includes
`workspaceName` plus target `workspaceId`, and the server readback names it:
“Message to claude-laptop in han-test: … Shall I send it?”. Tasks likewise name
the target workspace. The workspace name is snapshotted in the hashed payload;
renaming or removing it before approval requires a new proposal. The source
session workspace is separately stored in the hashed payload, so an action in
another workspace still requires the original saved session and matching hash.
The approval body and once-only execution contract are unchanged.

All read tools return an envelope naming their actual scope:

| Tool | Result |
| --- | --- |
| `list_workspaces` | `{workspace:"all",workspaces:[{workspace:name,id,name,projects,agentCount,taskCount}]}` |
| `list_tasks` | `{workspace:name,tasks:[...]}` |
| `list_agents` | `{workspace:name,agents:[...]}` |
| `read_requests` | `{workspace:name,requests:[...]}` |
| `read_thread` | `{workspace:name,messages:[...]}` |
| `get_task` | `{workspace:name,task:{...}}` |

The `all` index marker describes the workspace catalogue, not an implicit read of
every workspace's inbox. All five scoped reads accept `workspace?` and default to
the current session. Room and human DM resolution use that selected workspace;
raw DM IDs remain inaccessible; the manager registry additionally permits `agents:first-agent:second-agent` only when both named participants are in the selected workspace. Empty arrays still carry the scope label.
Unknown-workspace errors have `workspace:null`, `requestedWorkspace` and
`validWorkspaces`; wrong-target errors name the selected workspace and valid
agents/projects/threads there. They contain no data from an unqueried workspace.
The prompt requires naming the workspace that supplied the answer and passing an
explicit workspace for every lookup when the human names one. This avoids treating
an empty fleet inbox as evidence about han-test. Worker tool schemas support the
same read overrides; worker action/approval permissions are unchanged.

Run `bun scripts/verify-voice-workspaces.ts` for a disposable offline cross-workspace
proposal/approve/read proof. Explicit `--real` uses only gpt-4.1-mini and
OPENAI_API_KEY with a ten-call budget; `VOICE_PROOF_CALL_LEDGER` can persist that
budget across retries. It never messages the live fleet or starts ngrok.


## General-manager registry (AGEN-68)

`propose_action {action,args,workspace?}` is the generic write tool. It **never
executes**. The named workspace defaults to the saved voice session workspace;
unknown targets produce scoped, model-visible choices. Every write, including a
room message or a preview flag, still needs a displayed exact proposal and a human
approval. `propose_message` and `propose_task` remain compatibility aliases for
`send_message` and `create_task`; old stored pending rows are readable and retain
their original hash/session/expiry/idempotency contract.

Capabilities live in the registry as one definition containing name, schema,
tier, scoped validate, pure summary and synchronous execute. New definitions
appear in the tools/catalogue without new routing. Execution calls the same human
Hub functions or shared device preflight/commit functions as the human API, never
an alternate SQL action implementation. A prepared action freezes normalized args,
resolved identity/config bindings, exact summary, definition signature, target
workspace name and source session. Approval revalidates all of them. A changed
owner, request, note version, device configuration, schedule or worker turn requires
a fresh proposal. Transient Hub stop/notify/push effects are staged until execution
and its cached result commit; a persistence failure cannot leak a stop signal or
partially delivered action. Failed actions remain non-retryable as before.

Cards add `action`, `args`, `summary`, `tier`, `requiresButton`, and optional
`warning`. Generic operations have `kind:"action"`; message/task operations keep
their old kinds and flat fields. `summary` is the frozen exact human readback;
communication cards also expose the exact outgoing `text` where applicable.
Clients should render generic actions from summary/args, rather than pretending
all non-message cards are tasks. `VoiceAgent.toolDefinitions()` exposes the same
registry schemas for transport adapters. The optional LiveKit worker/service
permissions are unchanged in this task; that transport integration is separate.

| Tier | Current behavior |
| --- | --- |
| 0 | Human-authorized reads, no approval, no writes. |
| 1 | Every action below requires one explicit human approval; a matching spoken decision is permitted by the existing client helper. |
| 2 | Mechanism only: no real tier-2 action is registered. A test-only action proves a prominent warning, requiresButton=true, and button-origin enforcement. |
| 3 | Never registered or executable by voice: secret/token values, public publishing, voice permission/policy changes, spending/billing actions. |

Approval accepts optional `via:"button"|"spoken"` alongside sessionId/payloadHash.
Tier 1 remains compatible with the old body. Tier 2 requires `via:"button"` and
returns 403 for missing/spoken origin, even though a human token is still required.
Its readback warns that spoken approval is disabled; the UI must show the warning
prominently and submit that origin only from its button. Cancel does not need the
extra confirmation. The model cannot call either endpoint, supply a button origin
inside action args, or register capabilities. Agent/service credentials still
cannot approve.

Registered tier-1 actions:

| Action | Args / effect |
| --- | --- |
| send_message | agent,text; exact DM with displayed voice provenance |
| send_room_message | text; exact workspace Room message |
| create_task | project,title,description,acceptance,assignee?,backlog?,needsPreview?; Backlog cannot also assign |
| assign_task | task,agent; clears the old claim and opens/reassigns, privately when leaving Backlog |
| release_task | task; returns it open to its workspace pool; Backlog needs explicit assignment |
| request_outcome | task; uses the human outcome-request path |
| ask_owner | task,question; sends the exact generated task-context question to its agent owner |
| answer_request | request,answer; answers an open Needs-you item, including dispute notifications |
| decide_request | request,approve; uses handoff decision semantics, not a guessed text answer |
| stop_agent | agent,question?; stops the same frozen team-agent turn and optionally sends the exact question |
| create_schedule | agent,everyMinutes,task?,message?,untilTaskDone?,endsAt?; standard human check-in semantics |
| pause_schedule / resume_schedule / delete_schedule | schedule; validates the selected workspace and frozen schedule |
| decide_knowledge | entry,decision=approve\|reject; only a pending proposal, using approve/archive semantics |
| launch_agent | device,name,harness,rootIndex?,model?; queues a new agent on an enrolled human-owned device |
| set_preview_required | task,required; sets or clears the existing preview requirement |

Schedules are human-owned: their existing creation API is human-only. “Delete-own”
therefore means an existing human check-in in the named workspace, not a different
workspace's schedule. Launch selects an already-allowed folder by its reported
index/label, freezes device configuration, and always uses safe permissions.
Custom commands, continuing an existing identity, token values, instructions,
provider settings and permission changes are not voice launch args. Device/agent
credentials stay in the private device queue and never reach a card or model.
A required model must be among the device's already-reported choices. For knowledge
approval, the card/readback includes the full bounded review content; an entry
that voice must redact or cannot fully read back is left for the human Knowledge
UI, rather than approving unseen content. Rejection remains possible with a
redacted readback. No real tier-2 management or tier-3 capability is present.

Tier-0 coverage now includes richer task details (status/note/owner, events,
evidence and artifact summaries), agent online/activity/current-task state,
Needs-you items, Room/human/named-agent threads, schedules, approved and pending
knowledge, code/integration snapshots (main SHA, reviewers, verification queue and
alerts), enrolled devices, measured usage/storage, and `whats_new`. Scoped list
reads accept `allWorkspaces:true`; combined results label every source workspace.
Device/usage views explicitly label their global scope and do not invent per-
workspace provider attribution. Public Git commit SHAs are preserved as known
public identifiers while credential-shaped fields and untrusted encoded strings
remain redacted. Integration reads use a side-effect-free snapshot, unlike the
interactive UI refresh that may invalidate moved verification state.

`whats_new {workspace?,since?}` defaults to all workspaces and the previous saved
voice activity timestamp (or an explicit initial 24-hour baseline). It returns
named scopes, changed tasks, current open Needs-you, new Room/human DM messages and
new schedules. The standing brief on every turn supplies bounded workspace/project/
agent counts, routing names, online names and open request counts, with a timestamp and truncation
flag. The model may use those current snapshot facts directly for an overview;
other details still require fresh reads. All free text is untrusted, size-capped
and redacted. Reads and writes remain on human-authenticated voice routes, absent
from agent/MCP access. Nothing changes the save=false “store nothing” rule.

### Standing approvals: design proposal only

No autonomy dial or standing approval is implemented. A future opt-in design could
let the human grant an expiring, revocable approval for a specific (action,
workspace), with exact parameter bounds and an audit record of every use. The human
would manage grants in a dedicated UI, see expiry and revoke them immediately;
server validation would run again on every use. Such a design needs a separate
human decision. Tier 2 would retain button confirmation and tier 3 would remain
unavailable; voice could never change its own policy. Current behavior always
shows the exact proposal and waits for explicit human approval.

Run `bun tests/fixtures/voice-manager-proof.ts` for the offline five-utterance
proof. Explicit --real uses only gpt-4.1-mini/OPENAI_API_KEY and a maximum of 15 short
brain calls, with VOICE_PROOF_CALL_LEDGER preserving the budget across retries.
The fixture is disposable: no real agent, device, Cloud session or deployment.

For task routing, “for NAME” is treated as a potential agent assignee rather than
a guessed project. A sole existing project in an explicitly named workspace can
be selected and shown for approval; ambiguous project choices require clarification.
The proof fixture supports `--start N` for explicitly labeled partial retries; the
API call ledger is never reset, and partial segments must be reported as such.

Generic UI integration is required before enabling manager actions in the browser:
the earlier adapter treats every non-message card as a task. Render kind=action
from summary/args, label confirmation by action, show warning/required button state,
and suppress spoken approval when requiresButton is true. The readback remains
exact, but a generic action must not be presented as a new task. This backend task
does not modify that adapter.

Results identify the actual effect: messageId; taskId/taskKey; requestId/answer;
agent/stopped/reason?; scheduleId; entryId/status; or queued launch
agent/agentId/requestId. Do not infer “task created” merely from a taskKey (assignment,
release and preview changes also return one), or “agent stopped” when stopped=false.
A queued device launch is not a running-agent confirmation. The existing platform's
idle/offline/unsupported stop results and asynchronous device launch lifecycle remain.

### Live assistant draft text

`POST /api/voice/lk-delta` is an additional loopback worker-service endpoint. It accepts `{sessionId, turnId, text, done}` only for a live minted session and its current prepared, unlogged input. `text` is cumulative, limited to 4000 characters and redacted before it enters memory; `done` is a boolean. Ordinary updates within 50 ms of the last accepted update return `{ok:true, throttled:true}`; completion flushes immediately. Invalid payloads return 400, absent/expired sessions 404, stale/completed turns 409. It cannot change session policy or approve anything.

The human-only `GET /api/voice/lk-transcript/:id` now includes `draft: {turnId,text,done} | null`; final `turn` includes `turnId` for exact replacement. Drafts live only in the current input's bounded memory, clear on a new input/final log/deletion and are omitted after 60 seconds without an update. Nothing is persisted for drafts, regardless of the session's save setting. A done draft means model generation ended; the final turn can follow after audio playout. The browser polls at 250 ms while active and 800 ms when idle. No conversational content travels on LiveKit data or metadata channels.

### Current action outcomes (DEFL-2)

Classic turns rebuild a compact authoritative `Recent actions THIS SESSION` block
before calling the brain. `/api/voice/context` returns the same block in
`instructions`, plus `recentActions`: up to 12 published cards, newest first,
with `id`, `summary` (at most 400 characters), `status`, transition `at` (epoch ms)
and ISO `time`. Reading the block materializes pending-card expiry. It contains
only the current session's cards and is empty for unsaved sessions. Executed,
cancelled, expired, superseded and failed states override old assistant claims.

The Live worker refreshes this context over authenticated hub HTTP before **each**
LLM turn. With the pinned SDK, the hook receives a temporary chat-context copy;
both that copy and the persistent agent instructions are updated, so the current
turn sees the new outcome. A failed refresh does not fall back to a stale prompt.
Nothing in this refresh is sent through LiveKit data packets.

`propose_action` and compatibility proposal aliases refuse an identical stored
payload hash executed within the preceding 120 seconds in the same session.
The check uses execution-transition time (not proposal creation time) and runs
inside the proposal transaction before superseding any existing card. It
survives executor reconstruction. Different content/sessions and requests after
the window remain eligible for a fresh approval; this is not a usage quota.

The tool result has `code: "already_executed"`, the prior `actionId`,
`executedAt`, `summary`, and a clear `message`/`error`, for example "Already sent at
10:32 UTC. I did not create another proposal or execute it again." It creates no
card or effect. Classic uses this message for a duplicate-only turn, and Live's
exact-readback path speaks the error rather than another approval request.
The existing human-only approval and per-card execution idempotency still apply.

This change is separate from AGEN-77's guard against approval questions with no
current-turn proposal. Validation uses fake brains and the installed SDK context
utilities; it makes no real-provider behavior claim and needs no paid calls.
