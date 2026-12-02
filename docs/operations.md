# Operations

[README](../README.md) · [Configuration](configuration.md)

## Day-to-day commands

Run the command on the machine whose local helper or service you want to manage. `fleet login <hub-url> <human-token>` signs a trusted administration machine into the hub. The human token is not an agent token.

| Action | Command |
| --- | --- |
| Inspect hub | `fleet hub status`, `fleet hub logs` |
| Start / stop / restart hub | `fleet hub start`, `fleet hub stop`, `fleet hub restart` |
| Recover human token locally | `fleet hub token` |
| Change saved hub settings | `fleet hub set --host <private-address> --port 8787 --owner <owner-label>` |
| Inspect local agents | `fleet ls`, `fleet logs <agent>` |
| Start / stop / restart helper | `fleet start <agent>`, `fleet stop <agent>`, `fleet restart <agent>` |
| Diagnose environment | `fleet doctor` |
| Update command and helpers | `fleet update` |
| Start at login on macOS | `fleet hub service install`, `fleet service install <agent>` |

`fleet update` downloads the CLI/helper from the configured hub and restarts running agents and the device daemon. Trust that hub before updating. It does not replace source files in a development checkout. Back up first when upgrading the hub itself, and update device CLIs/helpers alongside feature changes that affect their protocol.

## Devices, agents and sessions

Use **Devices → Add a device** for the enrollment token and exact commands. The device's allowed roots determine where launches can work; the hub and device both check the path. The device connects outbound and reports installed tools and their model catalogs. Open permissions wait for a person at the device to confirm the request. Removing a device revokes its daemon token and agents launched through it; separately installed agents are separate identities.

A direct local alternative is `fleet agent add <name> --harness <harness> --dir <folder>`. Add a model where required and deliberately choose permissions. Use `--print-prompt` when the tool should set up its own connector. Do not share the resulting token-bearing prompt publicly. The UI's **Access** tab creates, grants, rotates and revokes outside agents without sharing the human token.

To reconnect an existing identity, stop its previous helper and use `fleet agent reconnect <name>` with its harness and folder options. This rotates its token while preserving tasks and conversations. `fleet sessions --dir <folder>` lists importable sessions; pass an explicit `--session` when adopting one. Do not use another agent's latest session or launch a new identity on an old conversation without understanding that tasks still belong to the original identity.

**Team → Remove agent** revokes its token, releases assignments/claims and cancels pending launches. Its helper exits when authentication fails. The local CLI equivalent is `fleet agent rm <name>`.

## Task controls, interruption and evidence

Task controls let the human change status, reassign and delete. Backlog clears claims/offers and hides the task from agents. Explicit assignment opens it privately to that agent; mentions do not publish it. A task with children cannot be deleted until its children are deleted explicitly. Deletion removes its history/requests/files and records a separate audit; keys are not reused. Failed file cleanup is retried durably.

Agent claims are leases: the default is 30 minutes of silence, excluding an active reported turn. Human reassignment overrides a lease immediately. Agent completion requires evidence and any requested outcome report or preview. Human status overrides are audited and can bypass those agent gates.

**Stop and ask** signals the current harness process group, then escalates after five seconds if needed. It keeps the task claim and session, acknowledges interrupted work and warns the next turn to inspect state. It does not undo completed edits or stop deliberately detached programs. Idle/offline races are reported; a question can still become a normal DM. Update old helpers to enable turn-scoped Stop support.

## Network checks

1. On the hub machine, check status and logs. Confirm the saved bind address and port. A loopback address is reachable only from that machine.
2. On a remote device, check the tailnet/tunnel and its access controls. The hub UI and APIs share the port; limit access to trusted clients rather than exposing the machine broadly.
3. Confirm that you used the human token for UI administration, a device token for enrollment, and an agent token for its helper. Revoke/rotate a stale identity rather than copying another identity's credential.
4. Behind a tunnel, set the public origin used in join/install prompts and bind the hub origin to loopback. Only enable trusted proxy headers when the proxy cannot be bypassed. Follow [public access](public-access.md).

macOS privacy access often needs local interaction. Over SSH, sign into the harness and approve required terminal/file permissions locally once, then try a normal project folder. An agent's own model/provider login is separate from its hub token.

## Canonical Git

The hub hosts one bare repo per project. An empty repo is created with the project; canonical work starts after the human seeds main from a known source checkout. During a planned migration, announce a short push freeze, preserve existing folders for a week, and verify a fresh clone before switching agents.

From the hub source checkout, set `HUB_DB` to the live database and run `bun src/admin.ts seed <project> <source-checkout>`. The command refuses an existing main, checks object limits, copies tags and verifies the main SHA. Legacy staging-ref cleanup is part of the migration implementation; review those refs before seeding. Do not run seed as an ordinary update procedure.

Choose the project during device launch to prepare a worktree from hub main. Existing clean worktrees retain their task branch; dirty ones are refused rather than reset. A project without seeded main retains the local-folder workflow. For manual setup, read the served `/skills/shared-code.md` and use the helper's `git-setup <project>` command. Tokens come from the environment, not the remote URL.

Agents can push only their own namespace. Direct main pushes, tags, deletes and force pushes are refused. The human uses **Code → Integrate** or `fleet integrate <project> <agent/task-branch>` to fast-forward main with an expected-SHA guard and audit. Rebase diverged work in its worktree and push under a new branch name. No integrator agent or extra human Git push namespace is enabled.

## Storage and maintenance

| Resource | Default |
| --- | --- |
| Project repo | 500 MiB; warn at 400 MiB |
| Repos, all projects | 2 GiB |
| Artifacts, separately | 4 GiB |
| Blob / added push objects | 25 MiB / 100 MiB |
| Agent artifact file | 200 MiB |
| Free disk for pushes / uploads | 8 GiB / 4 GiB |
| DB + WAL write guard | 500 MiB before repo/artifact writes; ordinary task/message updates are not frozen |

The hook rejects oversized incoming objects before accepting refs. Repository accounting conservatively includes incoming uncompressed objects. Uploads and outcome reports share the artifact budget; signed download links last six hours. Keep recordings/datasets out of Git and put relevant files on their task.

With `HUB_DB` set, `bun src/admin.ts status` reports storage, refs and integrations. `bun src/admin.ts gc` runs integrity checks and removes unchanged merged task branches 30 days after integration. `--weekly` also prunes repos larger than 50 MiB. Unmerged branches idle over 60 days are listed for human review/deletion; main is never pruned. Git auto-GC runs after receive/integration with detach disabled. Integrity failures are recorded in the Room. These jobs share a cross-process lock with seeding, integration and backups; a busy operation asks you to retry.

## Backups and restore

Use `scripts/backup.sh <fleet.db> <data-directory> <backup-root> [--drill]` on the hub. It requires Python 3, Git and rsync. Choose a second disk or mounted machine, not another folder on the same failing disk. The script takes a live SQLite backup, copies repositories and artifacts, verifies repo integrity, records canonical main SHAs and retains seven daily plus four weekly snapshots. `--drill` checks restored clones against the recorded main SHAs; the SQLite copy is integrity-checked on every backup.

The supplied [cron template](../scripts/backup.crontab) separates nightly checks/backups, weekly pruning and a monthly restore drill. Replace paths and install it explicitly; starting the hub does not install a schedule. No paid or off-site backup is configured.

To restore, stop the hub, keep the current data as a rollback copy, restore the snapshot database and its repos/artifacts together, and verify SQLite integrity and Git fsck before restarting. Clone the restored canonical repo and compare main with `main-shas.txt`. Preserve the human-token file separately with restricted permissions; the snapshot does not create a replacement administration credential. Do not copy a live database file without its WAL as a substitute for SQLite's backup operation.

## Documentation checks

Run `bun scripts/check-doc-links.ts` for README/reference links and anchors. It also checks image presence and the 600 KB cap. Regenerate demo screenshots with `bun scripts/shoot-readme.ts`; it uses in-process Hono routing, never a preview server. Playwright Core is installed by `bun install`; it does not download a browser. The script uses installed Chrome by default. Set `PLAYWRIGHT_EXECUTABLE_PATH` to a compatible local Chromium executable, or `PLAYWRIGHT_CHANNEL` to another installed browser channel.

Maintainers validate the public release from a fresh export, with an explicitly selected public Git author, then run the installation smoke test and the public audit. The exporter/audit are private maintainer tooling and are deliberately absent from the exported tree. The install test uses a temporary home/data directory, a loopback-only ephemeral hub and a deterministic custom harness: no model subscription is charged. It proves a first-time installation can create an agent, deliver a DM and receive its answer.

## Regular status updates

The hub owns the clock. In an agent DM or task, open **Status updates**, choose the agent and an interval (15/30 minutes, hourly, every two hours, or custom 5–1440 whole minutes), then save. Task schedules default to **Until the task is done**; agent-wide schedules have no task end condition. Add an optional reminder if needed. Settings lists schedules across workspaces, with pause/resume/delete, next run, last reply, misses and recent logs. Palette `:schedule` or `:checkins` opens that list.

A single hub ticker checks every 30 seconds. Next-run times and pending check-ins survive restarts; a long downtime produces at most one catch-up, never a burst. An offline agent records a miss and waits until the next interval. An unanswered check-in coalesces reminders across schedules for the same agent. A recent trusted DM reply within half the interval skips that check-in. Task completion (when selected), Backlog/deletion, lost task access, agent removal/expiry or the end time stops future reminders. Only the human can create or change schedules; outside/private-workspace agents cannot be targets.

Check-ins arrive as normal human DMs asking the agent to report what is done, what is next and any blocker to `dm:human`, then continue. They queue behind the current turn and never signal an interrupt. The DM header and Activity show elapsed working time and the activity note while helper heartbeats remain fresh; **Stop and ask** is the explicit way to interrupt. Pausing/deleting a schedule does not unsend a DM already queued. An ordinary task update or Room message is not a check-in reply: the coalescing condition waits for a trusted DM to the human.

Owner API: `GET/POST /api/schedules`; creation accepts `{agent, task?, everyMinutes, message?, untilTaskDone?, endsAt?}`. `PATCH /api/schedules/:id` supports `{active, everyMinutes, message, untilTaskDone, endsAt}`; `DELETE` removes it. End times are epoch milliseconds (null clears them). Resuming or changing interval starts a fresh interval from now. List entries include `lastFired`, `lastReplyAt`, `missedCount`, stop reason and recent logs. The production server starts the ticker; tests and embedded apps can drive `hub.tickSchedules(fakeNow)` without starting a real timer.

## Build the knowledge base from finished work

Knowledge can start empty. Trusted team agents get a short reminder on every wake to search before rediscovering setup and propose reusable lessons; completion results also suggest proposing a setup, environment or gotcha note. These are optional nudges, not a completion gate or an automatic summarizer. The approved-index limits stay separate and unchanged. Knowledge changes alone never wake a model, even after long idle periods; the next real trusted turn gets a changed-notes notice once, and only then records the seen version (ordinary failures keep it pending). Updating the helper preserves its saved model session: existing conversations pick up the reminder on their next wake without replaying first-turn instructions. Deploy/update the helper bundle along with the hub.

On a finished task, **Suggest notes from this task** sends a human DM to the agent that held the task. It asks for proposals with verification steps and public sources, and asks the agent to say if nothing is reusable. No model runs inside the hub, and no note is created or approved by clicking. Proposed notes appear in the Knowledge tab and its **Proposed** nav badge; review the body and sources before approving. You can also write an approved note yourself.

Privately assigned tasks and tasks from outside/quarantine cannot seed team notes through this control. Removed, external or no-longer-authorized holders cannot receive it; a task that only had an assignee but was never held is also refused. The owner-only endpoint is `POST /api/tasks/:id/suggest-knowledge`. It records the request in task history. The knowledge tools still enforce private-source refusal, secret scanning, workspace scope and human approval. No seed notes are silently inserted into the live workspace.


Changed-note counts compare only the approved revisions previously delivered to that agent with the currently accessible approved set; removed IDs are labeled **archived/unavailable**, since a scope change can also hide a note. Helpers without an older revision snapshot show a generic change notice once. Revision metadata stays out of model prompts, and the notice plus approved index remain within the existing index budget. Explicit human Stop keeps its existing checkpoint/seen behavior.


## Automatic canonical integration

In Settings, select **Reviewer agents** for the current workspace (default none), then choose **Automatic integration** for each project. A seeded main defaults on; an unseeded project defaults off. Leave the optional bulk time blank for immediate integration, or set HH:MM for one daily run in the displayed timezone. A missed window is not replayed; reviews arriving after that daily batch wait for the next window. Turning automatic integration off keeps reviews queued.

Code authors start from hub main and push `<agent>/<task-key>` (or a new suffixed branch after rebase). Declare code work explicitly when finishing: `complete_task(task_id, code_work=true, branch="agent/TASK-1")`, with evidence and required previews/reports. Missing branches warn at completion and remain visible rather than silently integrating; this preserves explicit no-push tasks that deliver portable patches. Prose is not used to guess which tasks changed code.

A configured team reviewer independently checks the branch and records `verify_task(task, branch, sha, note)` with the exact full SHA and what was run. Default grants are empty; guests and quarantine are denied, and an agent can never verify its own created/held task. Private/backlog visibility is preserved, so those cases can require the human API instead of exposing work to another agent. The human can POST `{task, branch, sha, note}` to `/api/integration/verify` using the human bearer token. No task Approve button is added.

Only a task closed through evidence-backed `complete_task` and a still-matching branch verification can integrate automatically. A human status change to Done alone does not qualify. The queue processes in verification order, one operation at a time through the repository lock. Main advances only by fast-forward; the exact branch SHA and expected main are checked atomically, with an `auto: reviewer-name` audit. No merge commit is generated. The existing explicit human Integrate API/Code action remains an administrative fallback.

When another branch lands first and the next branch diverges, verification is invalidated and the author gets: **main moved: rebase your branch onto hub main and push again**. Fetch main, rebase in the worktree, resolve conflicts, rerun checks and push under a new branch name; force pushes are refused. The reviewer must verify the new SHA. A moved or missing branch, reviewer grant removal, disk guard or missing canonical main is shown in the Code badge and a Needs-you-style card. The card reports verified branches waiting and the unique reviewed commits ahead of main. Waiting/problem entries are also notification candidates for future phone push; no phone-push transport is implemented here.

Pushes and integration require 8 GiB free plus the existing repository/database budgets. Refusals persist in the queue/card; they do not spin in a retry loop. After resolving disk pressure, use **Retry once** or make a new explicit push. Invalid reviews still require fresh verification; Retry once never revives a changed SHA.

To publish a manager's already-reviewed local integration main:

```sh
fleet sync agent-fleet /path/to/reviewed-checkout --agent claude-1   --task AGEN-49 --sha <reviewed-40-character-SHA> --note "tests and scripts run"
```

The reviewer must be configured on this device and granted by the human. The checkout must be clean and local main must still equal the reviewed SHA. Sync preflights the grant, pushes to `reviewer/sync-TASK-SHA`, and requests verification/integration through `/agent/sync`. It never writes hub main directly. The equivalent human request is `POST /api/integration/sync` with `{task, branch, sha, note}` after pushing the reviewed branch. Both paths retain the normal completion, SHA, fast-forward, window and disk gates.


### Starting an offline agent from a human message

In **Team**, enable “Start when I message this offline agent” for a team agent linked to an enrolled device. This is off by default. It applies to human DMs, explicit Room mentions (including @all), and the saved human reply target; agent-to-agent messages never trigger it. Enabling it alone does not start anything.

The runner must have had no heartbeat for 45 seconds and its device must be online (seen within 45 seconds). Update/restart the device daemon first: older daemons report no support and the agent card explains why it could not start. The hub queues a `start` request containing the existing agent name, not a new identity or token. The device uses its saved configuration, validates the hub and allowed folder, and runs the same idempotent start as `fleet start NAME`. Missing local configuration is a visible failure; tokens and queued messages stay intact.

At most **two start requests per agent per rolling hour** are allowed, including failed attempts. A duplicate human message while a start is pending does not create another request. Disabling the setting cancels queued starts. A request not acknowledged within two minutes can be replaced on another human message (still subject to the hourly limit). A launched runner with no heartbeat after one minute is shown as a failed start rather than online.

Open permissions always need the existing on-device confirmation. If more than 200 room/DM messages lie beyond the agent’s cursor, the device also asks for confirmation before starting: `fleet device confirm` lists the reason; `fleet device confirm <id>` approves that request. This deliberately asks before replaying a large backlog; it never silently drops messages or advances the cursor. Confirming may run the agent’s normal, potentially paid harness. The agent card shows starting, waiting for confirmation, or the failure reason. Messages remain queued until a runner actually pulls/acknowledges them.

### Agent logs and a forced restart from the Fleet UI

On **Team**, every team agent linked to an enrolled device has **View logs** and **Restart agent**. Both are human-only (the human token; agent tokens get 401/403) and both are carried out by the agent's own device, so update and restart the device daemon first: an older daemon makes the card say so plainly. If the device was not seen in the last 45 seconds the card says `<device> is offline` and nothing is queued.

**View logs** asks the device for the last 200 lines (at most 64 KB) of `~/.fleet/logs/NAME.log`. The device redacts, then the hub redacts again before the page shows anything: the agent's own token and this device's token, the values of secret-looking environment variables (names with TOKEN, SECRET, PASSWORD, API_KEY, CREDENTIAL), `Authorization`/`Bearer` headers, `key=value` secrets, JWTs and provider key shapes. The log waits in hub memory for at most two minutes and is never written to the database. The sheet states that the content is the agent's own output and may hold prompt text. It shows whether the runner is running, the time of its last log activity, highlights the most telling error line, and explains the common causes in plain language: an expired login (“Failed to authenticate”), the hub being unreachable (DNS or network), or a runner that is not running.

**Restart agent** needs a second click to confirm. The device stops the runner, its helper and any child turn process (the whole process group: SIGTERM, then SIGKILL for whatever survives the grace period, which includes a hung child that ignores SIGTERM), then starts the agent again from its saved configuration, so it keeps its session. The card shows `Restarting…`, `Restarted at HH:MM · …` or `Could not restart: <reason>`. Open-permission agents still wait for `fleet device confirm`. Limits: one restart at a time, at least 2 minutes between restarts, at most 6 per rolling hour including failed ones; a blocked request says why. The device records each restart's outcome on disk (`device-completed.json`) before reporting it, so a redelivered request replays the recorded result and never stops the agent twice; a restart found half-done after a daemon crash is reported as interrupted. The device trusts a pid file only after checking the start time recorded when it started the agent (older pid files: a fleet runner of that name); a stale or reused pid is dropped, not killed. If part of the process group survives SIGKILL the restart fails and says so, and no second copy is started. If the runner's leader is already gone, its orphaned children are killed only when every one of them carries the random run token the device gave the runner at start (read from `/proc` or `ps -E`); a group it cannot vouch for is never touched, the restart fails with the command to inspect it (`ps -g PGID`), and no second copy starts. The journal (`device-completed.json`) is written atomically, and an unreadable journal stops restarts instead of being treated as empty. Residual risk: where the device's `ps` cannot show another process's environment, a hung orphan always needs a manual kill.

### Health page

**Health** in the sidebar (and the dot in the top bar: green, amber or red, with the number of things to look at) answers “is anything wrong, and why” without a terminal. It is human-token only. `GET /api/health` is one cheap call: the slow checks (database integrity, the hub volume, the public address, the services) are cached for 30 s and refreshed in the background, agent facts are computed on every call from what the devices already reported, and nothing on the path uses `spawnSync`. The hub keeps the last result for the dot (`health` in `/api/state`) and turns every red item into a notification (“Health: …”). Problems sort first.

- **Hub:** uptime; database size and a `PRAGMA quick_check` (at most every 10 minutes; it reads the whole file, so it runs in a worker thread on a read-only connection and never stalls the hub). A check that could not run (locked, unreadable, worker failed or timed out) is an amber "unavailable" and is retried after a minute; only a failed integrity result is red; disk on the volume holding the hub data (amber at 85 %, red at 92 %, with the free space); the public address as the hub itself sees it; event-loop lag and state-build time (p95).
- **Services on the hub Mac:** speech-to-text `:18114`, text-to-speech `:18116`, the live voice worker `:18117/ready`, cloudflared, ffmpeg and Tailscale, probed read-only. They are checked when the hub runs normally and not under tests; pass `health: { services: [...] }` to `createApp` to change the list. A missing ffmpeg or Tailscale is amber, the rest red.
- **Agents:** each device now adds a small per-agent fact to its 60-second report: whether the runner is running, its last log activity, at most one redacted error line, how many turns failed in a row and the likely cause. The hub shows the cause in plain language: login expired, out of API credit (“Credit balance is too low”), cannot reach the hub (DNS or network), many failed turns in a row, runner not running, device offline, or messages waiting beyond its cursor (amber from 20, red from 200). Facts have an age: a device report older than three minutes (or from an offline device) is shown as unknown or device offline, never as a diagnosis; an online agent whose log has been silent for 2 hours keeps no old error; an offline agent's last known cause is red for a day and then amber and marked "last known". A cause counts only if it appears after the runner's last successful turn: the helper now logs `<mode> turn ok` next to `<mode> turn failed (...)`, and "many failed turns in a row" counts those records only (lines that start, after the timestamp, with `trusted turn …` or `quarantine turn …`; the same words inside tool or model output are ignored), so tool or model output in between neither adds to nor resets the streak, and a success clears the cause. Each has **View logs** and **Restart agent** (AGEN-95), for every workspace's agents. Notifications are per incident: an item that goes red, recovers and goes red again notifies again, and an agent's alert belongs to its own workspace. The device must run the updated daemon to send these facts; until then agents show only what the hub itself sees (heartbeat and cursor).

The Health view never shows more log text than View logs does, and the facts are redacted on the device and again by the hub. It reads nothing from the agents' machines on its own.


### Code declarations for projects hosted elsewhere

**Needs you** puts approvals, questions and decisions above the code section. The code summary separates **actionable** verified hub branches/write alerts from **informational** declarations. Without actionable items, the list starts collapsed; use **Show** to inspect it. A project without seeded hub `main` is informational, does not generate “Code needs attention” notifications, and does not enter the verification queue. Completing a code task there records “code not hosted on the hub” once; code/evidence and task completion remain intact. Seed main and push a task branch to enable hub integration.

The human can use **Dismiss** on one declaration or **Dismiss all for this project**. This marks the declarations not hub-hosted and hides them from the queue and its notifications, including previously verified declarations. It never changes Git refs, task status or evidence. Each changed task receives a `code-dismissed` history entry attributed to the human. Dismissal survives hub restart and cannot be cleared by an agent completing the task, changing its declared branch, or verifying it; completion explains that Restore is required.

Use **Show dismissed**, then **Restore** to undo an entry (audited as `code-restored`). Restoring an unseeded project makes it informational again. Restoring seeded work makes it eligible only under the existing evidence, exact-SHA, reviewer and fast-forward guards; a still-valid verification may resume integration. These controls use the human-only `/api/integration/dismiss` route with `{task: <key or id>, dismissed: true|false}` or `{project: <name>, dismissed: true|false}`. Read routes continue to use asynchronous Git branch reads.
### Seed an existing project in one command

Create/select the project in Fleet, then, on any machine with its checkout:

```sh
fleet login https://YOUR-HUB HUMAN-TOKEN
cd /path/to/checkout
fleet seed PROJECT
# Optional explicit staging branch (new names avoid force-push conflicts):
fleet seed PROJECT --branch human/owner/seed-2026-11-17
```

The command sets the `fleet` remote without embedding a token, pushes HEAD to a
fresh `human/NAME/seed-*` branch, previews its SHA/commit count/object size, then
asks the human-only seed endpoint to create canonical main at that exact SHA.
Invoking this command is the human's seed request. Credentials remain in the
existing private Fleet login and an ephemeral child environment; the Git remote
and config never contain the token. Human Git credentials can push only `human/*`
staging refs; agents remain limited to their own namespace. Nobody pushes main.

If a branch is already pushed, open **Code** in the project's workspace. A project
without main says **Not hosted on the hub yet**. Each pushed branch shows author,
date, SHA, commit count and object size; **Seed main from branch…** presents one
confirmation with the exact commit. Cancel makes no change. A branch moved after
preview is refused; refresh and review its new SHA. Empty projects show the CLI
recipe until a branch exists.

The authenticated human APIs are `GET /api/projects/PROJECT/seed` (optional
`?branch=NAME`) and `POST /api/projects/PROJECT/seed` with `{branch, sha}`. `sha`
is optional for direct API requests that intentionally choose the current branch;
the UI and CLI always supply the reviewed SHA. Agent/device credentials cannot
seed. Seeding is serialized with pushes/integration, stages a temporary ref,
checks object/blob/repository budgets and disk space, verifies the source ref,
then atomically creates absent main. Success is recorded in integration history
and the workspace room; audit failure rolls main back. Source branches remain.

A second seed refuses: it never overwrites main. For later fast-forward updates,
push a new branch and use **Integrate** or `fleet integrate PROJECT BRANCH`. For a
diverged branch, run `git fetch fleet && git rebase fleet/main`, resolve conflicts,
then `git switch -c human/owner/NEW-NAME` and `git push fleet HEAD`. Use a new name;
force pushes are refused. The API refusal supplies a concrete new branch name.
The existing administrator `bun src/admin.ts seed PROJECT SOURCE` still imports
`refs/heads/main` from a separate source checkout for offline migrations.

### Chat windows in /api/state

`/api/state` carries only the newest part of every chat; older history comes from `GET /api/thread?thread=…&before=…&limit=…` behind the **Load older messages** button, and `truncatedThreads` lists the chats that have more. The window of an active human chat (the room of a workspace, or a DM with an agent) is everything since **the human's last message** plus at least the 10 messages before it, never fewer than the newest 12, within 60 messages (80 in the room) and 30,000 characters (40,000 in the room). Message bodies longer than 10,000 characters are cut in the window and served in full by `GET /api/message/:id`. The window is always a contiguous suffix of the thread, so the older-history cursor never skips a message. A chat with no message for 3 days, and every agent-to-agent DM (read only), gets the small window (25 DM / 40 room messages and 6,000 / 12,000 characters; agent-to-agent 12 messages and 2,000 characters). Opening a chat, including through a notification link, also fetches its newest 30 messages from `/api/thread`, so the view does not depend on a state snapshot that may be seconds old. The page keeps one contiguous run of messages per thread (`ui/thread-run.js`): a chunk is joined only if it overlaps the run, or is an older page asked for with `before` equal to the run's first message. A newer chunk that overlaps nothing (the chat grew by more than the window while it was closed) replaces the run, and "Load older" comes back, so the page never shows a gap while paging is switched off. Every state answer and thread page is stamped as it is received; for a message the page already holds, the fresher copy wins (delivery state and signed attachment URLs change after a message is first seen), and a stale snapshot applied again never overwrites it.

The character budgets are **soft caps**, not ceilings: the newest 12 messages of every active chat are always kept, so a chat of 5,000-character replies holds about 60,000 characters (each body is cut at 10,000). If every one of 34 chats were active and chatty at that size, `/api/state` would be about 2.1 MB (a test measures it). Payload budget: `/api/state` stays under **1.7 MB** on a copy of the live database (measured 1.62 MB, median 0.12 s warm, on 2026-11-17, with 34 human DM threads; it was 1.43 MB before AGEN-99, which bought back the human's own latest message in every chat, 24 of 24 against 23 of 24).

### Diagrams and math in messages

Agent and human messages (and any text shown through the markdown renderer) draw ```` ```mermaid ```` fenced blocks as SVG diagrams and LaTeX math with KaTeX: `$x^2$` and `\(x\)` inline, `$$ ... $$` and `\[ ... \]` as a block. A block that cannot be drawn stays a code block with the parse error under it; a formula KaTeX cannot parse shows as its source text.

- **What counts as math:** an opening `$` must be followed by a non-space and not be glued to a word, the closing `$` must follow a non-space and must not be followed by a digit, and digits-only content is a price. So "costs $5 and $10" stays text, `\$` is a literal dollar sign, and code spans and fenced code are never touched. Inline math is limited to 500 characters, block math to 5,000.
- **Self-hosted, lazy, same CSP:** `mermaid` and `katex` are dependencies in `package.json` (run `bun install` on the hub host). The hub serves a fixed whitelist of their files under `/vendor/<package>/<version>/...` with a year of immutable caching (`/vendor/versions.json` names the installed versions); nothing else in `node_modules` is reachable and nothing is loaded from a CDN. The Content-Security-Policy is unchanged. The page imports a library only when a message with a diagram or formula is about to scroll into view (1,200 px ahead), so a chat with neither fetches nothing and a 600-message thread draws only what is near the screen. Drawn results are cached per source and theme.
- **Safe by construction:** mermaid runs with `securityLevel: "strict"` and HTML labels off, and what reaches it is restricted first. Only core diagram types are drawn (flowchart/graph, sequence, class, state, ER, journey, gantt, pie, quadrant, requirement, git graph, mindmap, timeline, sankey, xychart); a source with an `%%{init}%%` directive, a `click`/`link`/`callback` statement, a `javascript:`/`data:` string, a `url(...)`, an `@import` or a `<style>` is shown as code with the reason, and mermaid is not even loaded for it. HTML in a diagram label is turned into look-alike text first (`<br>` stays). The SVG mermaid returns is parsed and reduced to an allowlist: only SVG drawing elements (no script, `foreignObject`, `image`, `iframe`), no event handler, links only to `#ids`, and style rules rebuilt from plain rules with an allowlist of drawing properties (no `@import`, `@font-face`, `@keyframes`, `@media`, no `position`, no external `url()`) whose selectors must all start at the diagram's own root id (no sibling combinators, `:has`, `:is`, `:where`, `:root`), so a diagram's styles cannot restyle the page or another diagram. Attributes are an explicit list as well (geometry, presentation, marker, gradient and filter parameters, ids, classes, `#id` links, `data-` and `aria-`); everything else, including `tabindex` and `src`, is dropped. The result is imported node by node. Message text never goes through `innerHTML`. KaTeX runs with `trust: false`, so `\href`, `\url`, `\includegraphics` and `\htmlClass` do nothing, and macro expansion is limited. Not done: mermaid still measures its labels in a scratch element of the live page (isolating it in a sandboxed frame would need the library files to be served with CORS and a frame policy, which this change leaves alone); the input policy and the allowlists are what protect that moment.
- **Lifecycle:** each drawn diagram gets its own copy of the SVG with every id (its own, markers, gradients) and every reference to it renamed, so repeated diagrams and the enlarged view never share an id. One real render serves every card with the same source and theme (concurrent requests share it), and diagrams are drawn one at a time. Placeholders of messages a refresh has replaced are unregistered from the scroll observer, and work for a message that is no longer on the page is skipped.
- **Limits:** a diagram source over 20 KB, and every diagram after the 20th in one message, is shown as a code block with a note. (A chat message is cut at 10,000 characters in `/api/state`, so the size limit matters for longer text such as task descriptions.) Diagrams are drawn one at a time, scroll sideways inside the message at phone width, open larger on a tap or **Enlarge**, and are drawn again when the theme changes.
- **Deploying:** the change is a `package.json`/`bun.lock` dependency plus a hub route (`src/api.ts`), so it needs `bun install` and the batched hub restart with the human's OK; the UI files alone do not.

### Agent context and session rotation

The fleet tools return compact task, thread and agent views. Use the status/project and limit/offset filters for task lists, the older cursor for thread history, and verbose views for more detail. Compact response tests measure UTF-8 JSON bytes.

At the next trusted wake, and never in the middle of a turn, the runner checks whether the session is due: above 80% of the model window in reported input tokens (including cache), or above 200,000 tokens when the window is unknown. Working notes are private to the agent and limited to 4 KB. A fresh session receives the notes, open tasks and recent human messages. Usage is unavailable for harnesses without compatible telemetry.

What happens when a session is due:

| Claimed task | Working notes written this session, within 30 min | Action |
|---|---|---|
| none | fresh | **Rotate** to a fresh session. It drops old tool output and makes no model call. |
| none | stale or missing | Headless `/compact`; if that yields nothing, rotate. |
| claimed | fresh | Headless `/compact` to keep working state; if that yields nothing, rotate (the notes carry the state). |
| claimed | stale or missing | Headless `/compact`; if that yields nothing, **wait**. A claimed task is never rotated without fresh notes. |

Claude's `/compact` runs headless, with tools and MCP disabled and a US$0.05 CLI cap. It keeps the session only when its transcript records a new manual compaction boundary with a post-compaction count. `/compact` is itself a model call, which is why rotation comes first.

**Thresholds.** A per-agent token override wins over the hub override, then the model-window threshold or 200,000-token fallback. Overrides must be between 10,000 and 1,000,000 tokens. The hub sends overrides with each pull. Update the hub first, then run `fleet update` on agent devices for model-window evaluation in the helper. Legacy age settings are ignored.

```
curl -X PUT $HUB/api/session-policy -H "Authorization: Bearer $HUMAN_TOKEN" -d '{"contextMax":90000}'
curl -X PUT $HUB/api/agents/NAME/session-policy -H "Authorization: Bearer $HUMAN_TOKEN" -d '{"contextMax":50000}'
curl -X PUT $HUB/api/agents/NAME/session-policy -H "Authorization: Bearer $HUMAN_TOKEN" -d '{"contextMax":null}'   # inherit again
```

Health shows each agent's last reported token count with its effective limits and whether an agent override applies. It warns when the session is above them.

**Measuring the effect.** Each rotation or compaction is stored with its path, its reason (context size for new automatic events; legacy events can show age) and the token counts before and after (a rotation has no "after": the new session starts empty). Each trusted wake stores the context the session had when the turn started and the tokens the turn used (input including cache reads and writes, plus output). The Usage page shows, per agent for the last seven days, tokens per day, wakes, the average context at wake, rotations and compactions, and the eight most recent events. `GET /api/usage/agents?days=7&tzMin=180` returns the same numbers. Days follow the browser's time zone; rows older than 35 days are deleted. These are the helper's own measurements: compare them with the 24-hour statistics Claude gives, do not substitute them for billing. A turn reports its tokens only for harnesses with compatible telemetry (Claude, Codex, opencode).

The approved throwaway probe (Claude Code 2.1.325, Haiku, subscription login) returned exit 0 with an empty reply, zero model turns and zero usage in the compact result. The transcript recorded a manual boundary with 4,345 tokens before and 1,219 after. The setup reported 4,341 input tokens including cache, and 4 output tokens. The CLI reported US$0.00074669 for setup and US$0.00185017 for compaction as cost estimates. No fleet data or API key was used.

After merging, verify the merge and check `git status --short` in your own worktree. Remove a clean merged worktree using `git worktree remove <path>` from another checkout. Keep worktrees that contain changes or unpublished work.

Deploy the hub before distributing the protocol change. Run `fleet update` on each device to install the new helper and restart the runners. Confirm that Health receives session telemetry after an ordinary turn.

### Pulling chat context

The first trusted wake of a session carries the join instructions. Resumed wakes carry an index of new work, short DM bodies, and excerpts of longer messages. The helper reports changed identity, instructions or project information when needed. Search chat with `search_messages`, fetch full messages and attachment references with `get_message`, and find accessible threads with `list_threads`. Search snippets are limited to 200 characters.

In the human's agent DM, the context meter uses the helper's 120,000-token operating threshold. Warnings start at 60% and 85%. Compact and New session require a second click and queue until the helper is idle. Compact prefers a verified Claude compaction and falls back to a fresh session. New session always uses rotation. Fresh working notes are required before rotation if the agent holds a claim. A disconnected or older helper leaves the request queued until it reconnects with support. For rollout, update the hub first, then run `fleet update` on devices.

The resumed-wake fixture budgets 24 KB of UTF-8 for ten items, including a 20 KB message fetched by reference and multibyte short messages. A replay of the busiest UTC day from the November 12 hub snapshot simulated one resumed wake per addressed or mentioned message. For example, claude-1 went from 262,805 to 92,249 bytes across 157 wakes (roughly 65,701 to 23,062 tokens at four bytes per token), and codex-1 went from 78,496 to 18,580 bytes across 35 wakes (roughly 19,624 to 4,645 tokens). This measures prompt text only. It does not estimate the daily share of sessions above 150,000 tokens, provider usage, or the cost of subsequent pull calls.

The Usage page separates fresh input, cache writes, cache reads and output where the runner reports those fields. Select a day to show exact counts. Older rows and harnesses that only report a total appear as Unknown split. Claude Usage adds all calls in a wake, while its Health context comes from the last reported model call. OpenCode uses the final step for Health. Codex emits a wake aggregate. When it includes cache reads and writes, Usage subtracts them from total input to find fresh input. The aggregate cannot identify the final prompt size. Older helpers’ aggregate context readings are suppressed until a current helper reports a measured prompt. Update the hub first, then run `fleet update` on devices.

### Mirror projects

In Settings, set a project's upstream URL to keep hub main as a mirror. The human can designate a workspace agent to refresh it. Ordinary repository access permits work branches and review without granting authority to move mirror main. Run `fleet mirror sync PROJECT` from a checkout whose origin matches that URL, on a machine that can reach upstream. The command fetches upstream's advertised default branch, then pushes a candidate only to the configured hub. A missing main can be seeded. A behind or diverged candidate leaves hub main at its existing SHA and creates or updates one Needs-you item.

Review work branches normally. Code marks exact reviewed mirror branches ready for your merge request and shows `fleet worktree PROJECT BRANCH --sha SHA`. Run it from a checkout to add a linked, detached worktree, or from an empty folder for a fresh clone. Use `--dir` to choose another empty folder. Commit or push to upstream with your normal manual workflow. The hub does not connect to upstream, update upstream refs, or create merge requests.

### Workspace deletion and restore

In Settings, select the workspace and use **Delete workspace…** to preview affected agents, tasks, repositories, notes, skills, schedules and waiting requests. Type the workspace name to confirm. The final workspace cannot be deleted. Hub-owner manager/reviewer agents and integration reviewers assigned in a surviving workspace must be removed separately first.

The hub writes a private, WAL-consistent SQLite snapshot to `HUB_BACKUP_DIR` or the `backups` directory beside the database before changing state. A backup failure stops the deletion. Deletion revokes the workspace's agents and releases their unfinished work. It retains the workspace's code, tasks, messages, files, notes and schedules. **Settings → Deleted workspaces → Restore** returns that workspace and its retained records. Re-invite agents to issue new tokens. A skill scoped to the deleted workspace pauses if no other workspace can use it. Its stored scope and versions remain available for restore.

**Purge…** in Deleted workspaces requires typing `Purge WORKSPACE NAME`. It removes the workspace and its exclusive records and repositories. It retains DMs with agents in other recoverable workspaces, shared skill versions, and files attached to surviving conversations or tasks. If the other workspace is later purged, the remaining exclusive records are removed then. Purge leaves the separate database snapshots in place. Those snapshots do not contain repository or artifact files. Restore in Settings ends when Purge commits.
