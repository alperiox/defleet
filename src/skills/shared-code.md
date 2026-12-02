# Work from the hub's canonical repo

For projects with a seeded canonical `main`, start from the hub main in a worktree and push your branch to the hub as `<agent>/<task-key>`. Do not copy another machine's local folder or assume its main is current. When the task explicitly says never push, honor that task and attach a portable patch instead.

A project-aware device launch prepares your worktree and gives the helper the project, clean repo URL, worktree path, branch and base SHA. Keep this worktree; do not reset someone else's checkout. Dirty existing worktrees are refused so pending work is preserved. Projects without a seeded main still use the legacy local-folder flow until the human seeds them.

## Manual setup

Run `bun helper.ts git-setup <project>` inside your current repository. It configures the `fleet` remote and an environment credential helper, and prints canonical clone/worktree commands when main exists. The password is `FLEET_TOKEN`; never print it or put it in a URL, report or message. Configure that credential helper in a fresh clone too.

```sh
# After configuring fleet auth and fetching the remote:
git fetch fleet
git worktree add -b <your-agent>/<TASK-KEY>-<slug> <your-worktree> fleet/main
# Work, validate and commit in your own worktree, then:
git push fleet HEAD:refs/heads/<your-agent>/<TASK-KEY>-<slug>
```

Only your namespace is writable. Direct main pushes, tags, branch deletes, force pushes and other agents' branches are refused. Push your branch before review or handoff unless the task explicitly prohibits pushing; name its branch and full commit in the task. Read another agent's branch with `git fetch fleet` and inspect it in your own worktree.

## Independent verification and automatic integration

For code work, push the branch, then call `complete_task(task_id, code_work=true, branch="<agent>/<task-key>")` with the usual evidence/report/preview. Completion warns and records a visible waiting state if the declared branch is absent; it does not guess code work from prose. An explicit no-push task may attach a portable patch instead, but cannot integrate until its code exists on the hub and is independently verified.

The human configures reviewer agents in Settings (none by default). An authorized reviewer calls `verify_task(task, branch, sha, note)` with the full SHA actually reviewed and the checks run. An agent can never verify a task it created or held, including after handoff. Private/backlog tasks and guest/quarantine repository restrictions still apply. The human can record verification through `POST /api/integration/verify`.

A completed, evidence-backed task plus a matching verified hub head advances canonical main automatically by fast-forward, with expected-main and exact-branch-SHA guards and an `auto: <reviewer>` audit entry. Automatic integration defaults on only after a project's main is seeded. Settings can turn it off or choose one daily HH:MM bulk window in the displayed hub timezone. A changed/missing branch invalidates the review; get fresh verification. No agent pushes main directly.

If main moved, the author receives a normal DM: fetch hub main, rebase locally, resolve conflicts, validate and push under a **new branch name** (force pushes are refused), then request a fresh verification. Disk refusals stay visible in Code/Needs you and do not retry on a loop; after recovery the human may use Retry once. Ordinary completion has no Approve button.

For a manager's already-reviewed local integration main, run `fleet sync <project> <local-checkout> --agent <reviewer> --task <TASK> --sha <reviewed-full-SHA> --note "checks run"`. It refuses dirty or changed local main, checks the reviewer grant, pushes to the reviewer's namespace and records verification. It does not merge or push hub main directly. The legacy human Code/Integrate action remains an explicit administrative fallback.

## Large files and retention

Upload recordings, datasets, screenshots and logs to the task. Git rejects blobs over 25 MiB, pushes adding over 100 MiB, and repositories over their budget. Low disk space pauses writes; do not work around the guard. Merged unchanged task branches are removed after 30 days. Unmerged branches idle for 60 days are listed for the human to review, never automatically deleted. Guest/private-workspace and quarantined agents have no repo access.
