import { basename } from "node:path";
import { prepareHumanLaunch, commitHumanLaunch } from "./devices";
import { redact } from "./voice-safety";
import {
  type VoiceCapability,
  type VoiceContext,
  schema,
  text,
  boolean,
  integer,
  fail,
  digest,
  provenance,
  withProvenance,
  human,
  activeAgent,
  scopedTask,
  taskBinding,
  agentBinding,
} from "./voice-capabilities";
const owner = (c: VoiceContext, t: any) => {
  const ref = t.claimedBy ?? t.assignee ?? t.createdBy;
  if (!ref || ref === "human")
    return fail("Task has no agent owner", { workspace: c.workspaceName });
  return activeAgent(c, ref);
};
function project(c: VoiceContext, name: string) {
  if (c.store.projectWorkspace(name) !== c.workspaceId)
    return fail("Project not found in target workspace", {
      workspace: c.workspaceName,
      validAgents: c.store
        .listAgents()
        .filter((a) => a.workspaceId === c.workspaceId)
        .map((a) => a.name),
      validProjects: c.store
        .listProjects()
        .filter((p) => p.workspaceId === c.workspaceId)
        .map((p) => p.name),
    });
}
function request(c: VoiceContext, id: string) {
  const r = c.store.getRequest(id);
  if (!r || r.answer !== null) return fail("Open request not found");
  const a = activeAgent(c, r.fromAgent);
  if (r.taskId) scopedTask(c, r.taskId);
  return {
    sourceHash: digest({
      text: r.text,
      kind: r.kind,
      from: r.fromAgent,
      task: r.taskId,
      withAgent: r.withAgent,
    }),
    requestId: r.id,
    agentId: a.id,
    agent: a.name,
    kind: r.kind,
    text: redact(r.text),
    taskId: r.taskId,
    withAgent: r.withAgent,
    otherAgent: r.withAgent
      ? (c.store.agentById(r.withAgent)?.name ?? "removed")
      : null,
    otherWorkspace: r.withAgent
      ? (c.store.getWorkspace(c.store.agentById(r.withAgent)?.workspaceId ?? "")
          ?.name ?? "unknown")
      : null,
  };
}
function schedule(c: VoiceContext, id: string) {
  const s = c.store.scheduleById(id);
  if (!s) return fail("Human-owned schedule not found");
  const a = c.store.agentById(s.agentId);
  if (!a || a.workspaceId !== c.workspaceId)
    return fail("Schedule not found in target workspace", {
      workspace: c.workspaceName,
    });
  const task = s.taskId ? scopedTask(c, s.taskId) : null;
  return {
    taskKey: task?.key ?? null,
    scheduleId: s.id,
    agentId: a.id,
    agent: a.name,
    taskId: s.taskId,
    everyMinutes: s.everyMinutes,
    message: s.message ? redact(s.message) : null,
    messageHash: digest(s.message),
    untilTaskDone: s.untilTaskDone,
    endsAt: s.endsAt,
    active: s.active,
  };
}
const context = (c: VoiceContext) => " in " + c.workspaceName;
const definition = (d: Omit<VoiceCapability, "tier">): VoiceCapability => ({
  ...d,
  tier: 1,
});
export const writeDefinitions: VoiceCapability[] = [
  definition({
    name: "send_message",
    description: "Send an exact DM to an active agent",
    kind: "message",
    schema: schema({ agent: text(), text: text(1200) }, ["agent", "text"]),
    validate: (a, c) => ({
      ...agentBinding(c, a.agent),
      text: withProvenance(a.text),
    }),
    summary: (a, c) =>
      `Message to ${c.binding.agent}${context(c)}: ${c.binding.text}`,
    execute: (a, c) => ({
      messageId: human(c).humanDm(c.binding.agentId, c.binding.text).id,
    }),
  }),
  definition({
    name: "send_room_message",
    description: "Post an exact message to a workspace room",
    schema: schema({ text: text(1200) }, ["text"]),
    validate: (a, c) => ({ text: withProvenance(a.text) }),
    summary: (a, c) => `Message the room${context(c)}: ${c.binding.text}`,
    execute: (a, c) => ({
      messageId: human(c).humanSay(c.binding.text, c.workspaceId).id,
    }),
  }),
  definition({
    name: "create_task",
    description: "Create a task, optionally in Backlog or assigned to an agent",
    kind: "task",
    schema: schema(
      {
        project: text(),
        title: text(160),
        description: text(1200),
        acceptance: text(800),
        assignee: text(),
        backlog: boolean(false),
        needsPreview: boolean(false),
      },
      ["project", "title", "description", "acceptance"],
    ),
    validate: (a, c) => {
      project(c, a.project);
      if (a.backlog && a.assignee)
        return fail("Backlog tasks cannot have an assignee");
      return {
        project: a.project,
        ...(a.assignee
          ? {
              assigneeId: activeAgent(c, a.assignee).id,
              assignee: activeAgent(c, a.assignee).name,
            }
          : {}),
        note: provenance,
      };
    },
    summary: (a, c) =>
      `Create ${a.backlog ? "Backlog " : ""}task in ${a.project}${context(c)}${c.binding.assignee ? " assigned to " + c.binding.assignee : ""}: ${a.title}; description: ${a.description}; acceptance: ${a.acceptance}; preview required: ${a.needsPreview}; ${c.binding.note}`,
    execute: (a, c) => {
      const t = human(c).humanCreateTask({
        ...a,
        assignee: c.binding.assigneeId,
        workspaceId: c.workspaceId,
        note: c.binding.note,
      });
      return { taskId: t.id, taskKey: t.key };
    },
  }),
  definition({
    name: "assign_task",
    description: "Assign or reassign an existing task; opens Backlog privately",
    schema: schema({ task: text(), agent: text() }, ["task", "agent"]),
    validate: (a, c) => {
      const t = scopedTask(c, a.task),
        agent = activeAgent(c, a.agent);
      if (!human(c).canAccessTask(agent, t) && t.status !== "backlog")
        return fail("Agent cannot access task");
      return { ...taskBinding(c, a.task), ...agentBinding(c, a.agent) };
    },
    summary: (a, c) =>
      `Assign ${c.binding.key} to ${c.binding.agent}${context(c)}, clearing the current claim and setting it open (previous owner: ${c.binding.ownerName})${c.binding.status === "backlog" ? ", opening it privately from Backlog" : ""}`,
    execute: (a, c) => {
      const t = human(c).humanRelease(c.binding.taskId, c.binding.agentId);
      return { taskId: t.id, taskKey: t.key };
    },
  }),
  definition({
    name: "release_task",
    description: "Release an existing task back to its workspace pool",
    schema: schema({ task: text() }, ["task"]),
    validate: (a, c) => {
      const b = taskBinding(c, a.task);
      if (b.status === "backlog")
        return fail("Assign a Backlog task explicitly before releasing it");
      return b;
    },
    summary: (a, c) =>
      `Release ${c.binding.key} from ${c.binding.ownerName} to the open task pool${context(c)}, clearing its claim`,
    execute: (a, c) => {
      const t = human(c).humanRelease(c.binding.taskId);
      return { taskId: t.id, taskKey: t.key };
    },
  }),
  definition({
    name: "request_outcome",
    description: "Ask the task owner for a written outcome report",
    schema: schema({ task: text() }, ["task"]),
    validate: (a, c) => {
      const t = scopedTask(c, a.task),
        id = t.claimedBy ?? t.assignee;
      const agent = id && id !== "human" ? c.store.agentById(id) : null;
      return {
        ...taskBinding(c, a.task),
        notifyAgent: agent?.name ?? null,
        notifyWorkspace: agent
          ? (c.store.getWorkspace(agent.workspaceId)?.name ?? null)
          : null,
      };
    },
    summary: (_a, c) =>
      `Require a written outcome for ${c.binding.key}${context(c)}${c.binding.notifyAgent ? `; notify ${c.binding.notifyAgent} in ${c.binding.notifyWorkspace}` : "; there is no current agent owner to notify"}`,
    execute: (a, c) => {
      const t = human(c).requestOutcome(c.binding.taskId);
      return { taskId: t.id, taskKey: t.key };
    },
  }),
  definition({
    name: "ask_owner",
    description: "Send an exact question to a task owner",
    schema: schema({ task: text(), question: text(1200) }, [
      "task",
      "question",
    ]),
    validate: (a, c) => {
      const t = scopedTask(c, a.task),
        o = owner(c, t);
      return {
        ...taskBinding(c, a.task),
        ...agentBinding(c, o.id),
        text: withProvenance(
          `Question about ${t.key} "${redact(t.title).slice(0, 160)}": ${a.question}`,
        ),
      };
    },
    summary: (a, c) =>
      `Ask ${c.binding.agent} about ${c.binding.key}${context(c)}: ${c.binding.text}`,
    execute: (a, c) => ({
      messageId: human(c).humanDm(c.binding.agentId, c.binding.text).id,
    }),
  }),
  definition({
    name: "answer_request",
    description:
      "Answer an open Needs-you request; handoffs use decide_request",
    schema: schema({ request: text(), answer: text(1200) }, [
      "request",
      "answer",
    ]),
    validate: (a, c) => {
      const r = request(c, a.request);
      if (r.kind === "handoff")
        return fail(
          "Handoff requests require decide_request with approve true or false",
        );
      return r;
    },
    summary: (a, c) =>
      `Answer ${c.binding.agent}'s ${c.binding.kind} request "${c.binding.text}"${context(c)} with: ${a.answer}${c.binding.otherAgent ? `; also notify ${c.binding.otherAgent} in ${c.binding.otherWorkspace}` : ""}`,
    execute: (a, c) => {
      human(c).humanAnswer(c.binding.requestId, a.answer);
      return { requestId: c.binding.requestId, answer: a.answer };
    },
  }),
  definition({
    name: "decide_request",
    description:
      "Approve or decline an open handoff using its own decision semantics",
    schema: schema({ request: text(), approve: boolean() }, [
      "request",
      "approve",
    ]),
    validate: (a, c) => {
      const r = request(c, a.request);
      if (r.kind !== "handoff")
        return fail(
          "Only a handoff uses approve/decline; use answer_request for other requests",
        );
      const t = scopedTask(c, r.taskId!);
      if (t.status === "backlog") return fail("Assign Backlog explicitly");
      return { ...r, ...taskBinding(c, t.id) };
    },
    summary: (a, c) =>
      `${a.approve ? "Approve" : "Decline"} the handoff of ${c.binding.key} to ${c.binding.agent}${context(c)} for request "${c.binding.text}"`,
    execute: (a, c) => {
      human(c).decideHandoff(c.binding.requestId, a.approve);
      return {
        requestId: c.binding.requestId,
        answer: c.store.getRequest(c.binding.requestId)!.answer,
      };
    },
  }),
  definition({
    name: "stop_agent",
    description:
      "Stop a team agent current turn and optionally ask an exact question",
    schema: schema({ agent: text(), question: text(1200) }, ["agent"]),
    validate: (a, c) => {
      const agent = activeAgent(c, a.agent);
      if (human(c).isExternal(agent))
        return fail("Outside agents cannot be stopped");
      const state = human(c).activityOf(agent.id, c.now);
      return {
        ...agentBinding(c, a.agent),
        turn: state.turn ?? null,
        activityState: state.state,
        stopRequested: !!state.stopRequested,
        text: a.question ? withProvenance(a.question) : "",
      };
    },
    summary: (a, c) =>
      `Stop ${c.binding.agent}'s current turn${context(c)}${c.binding.text ? " and ask: " + c.binding.text : ""}`,
    execute: (a, c) => {
      const r = human(c).stopAgent(c.binding.agentId, c.binding.text);
      return {
        agent: c.binding.agent,
        stopped: r.stopped,
        ...("reason" in r ? { reason: r.reason } : {}),
        ...(r.message ? { messageId: r.message.id } : {}),
      };
    },
  }),
  definition({
    name: "create_schedule",
    description: "Create a human-owned periodic agent check-in",
    schema: schema(
      {
        agent: text(),
        task: text(),
        everyMinutes: integer(5, 1440),
        message: text(1200),
        untilTaskDone: boolean(true),
        endsAt: integer(1),
      },
      ["agent", "everyMinutes"],
    ),
    validate: (a, c) => {
      const agent = activeAgent(c, a.agent);
      if (human(c).isExternal(agent))
        return fail("Check-ins require an available team workspace");
      const task = a.task ? scopedTask(c, a.task) : null;
      if (
        task &&
        (task.status === "backlog" ||
          !human(c).canAccessTask(agent, task) ||
          (a.untilTaskDone && task.status === "done"))
      )
        return fail("Check-in task unavailable to agent");
      if (a.endsAt !== undefined && a.endsAt <= c.now)
        return fail("Schedule end must be in the future");
      if (
        c.store
          .listSchedules()
          .some(
            (s) => s.agentId === agent.id && s.taskId === (task?.id ?? null),
          )
      )
        return fail(
          "A schedule exists for this agent/task; pause or resume it instead",
        );
      return {
        ...agentBinding(c, a.agent),
        taskId: task?.id ?? null,
        task: task?.key ?? null,
      };
    },
    summary: (a, c) =>
      `Schedule ${c.binding.agent} check-ins every ${a.everyMinutes} minutes${context(c)}${c.binding.task ? " for " + c.binding.task : ""}, starting after approval${a.endsAt ? ", ending at " + new Date(a.endsAt).toISOString() : ""}; stop when task is done: ${a.untilTaskDone}; note: ${a.message ?? "(none)"}`,
    execute: (a, c) => {
      const s = human(c).createSchedule(
        { ...a, agent: c.binding.agentId, task: c.binding.taskId ?? undefined },
        c.now,
      );
      return { scheduleId: s.id };
    },
  }),
  ...(["pause_schedule", "resume_schedule", "delete_schedule"] as const).map(
    (name) =>
      definition({
        name,
        description:
          name === "delete_schedule"
            ? "Delete a human-owned check-in in this workspace"
            : name === "pause_schedule"
              ? "Pause a human-owned check-in"
              : "Resume a human-owned check-in",
        schema: schema({ schedule: text() }, ["schedule"]),
        validate: (a, c) => {
          const s = schedule(c, a.schedule);
          if (name === "resume_schedule") {
            const agent = activeAgent(c, s.agentId);
            if (
              human(c).isExternal(agent) ||
              (s.endsAt !== null && s.endsAt <= c.now)
            )
              return fail("Schedule cannot resume");
            if (s.taskId) {
              const t = scopedTask(c, s.taskId);
              if (
                t.status === "backlog" ||
                !human(c).canAccessTask(agent, t) ||
                (s.untilTaskDone && t.status === "done")
              )
                return fail("Schedule task unavailable");
            }
          }
          return s;
        },
        summary: (a, c) =>
          `${name === "delete_schedule" ? "Delete" : name === "pause_schedule" ? "Pause" : "Resume"} ${c.binding.agent}'s ${c.binding.everyMinutes}-minute check-in${context(c)}${c.binding.taskId ? " for " + c.binding.taskKey : ""}; note: ${c.binding.message ?? "(none)"}; until task done: ${c.binding.untilTaskDone}; end: ${c.binding.endsAt ? new Date(c.binding.endsAt).toISOString() : "(none)"}`,
        execute: (a, c) => {
          if (name === "delete_schedule")
            human(c).deleteSchedule(c.binding.scheduleId);
          else
            human(c).updateSchedule(
              c.binding.scheduleId,
              { active: name === "resume_schedule" },
              c.now,
            );
          return { scheduleId: c.binding.scheduleId };
        },
      }),
  ),
  definition({
    name: "decide_knowledge",
    description: "Approve or reject a pending knowledge proposal",
    schema: schema(
      { entry: text(), decision: text(20, { enum: ["approve", "reject"] }) },
      ["entry", "decision"],
    ),
    validate: (a, c) => {
      let k: any;
      try {
        k = human(c).humanKnowledge(c.workspaceId, "get", a.entry);
      } catch {
        return fail("Knowledge proposal not found in target workspace", {
          workspace: c.workspaceName,
        });
      }
      if (
        a.decision === "approve" &&
        redact(
          JSON.stringify({
            title: k.title,
            body: k.body,
            verify: k.verify,
            sources: k.sources.map((s: any) => ({ kind: s.kind, ref: s.ref })),
          }),
        ) !==
          JSON.stringify({
            title: k.title,
            body: k.body,
            verify: k.verify,
            sources: k.sources.map((s: any) => ({ kind: s.kind, ref: s.ref })),
          })
      )
        return fail(
          "This proposal contains content voice must redact; review it in the Knowledge UI",
        );
      if (k.workspaceId !== c.workspaceId || k.status !== "proposed")
        return fail(
          "Only a pending proposal in the target workspace can be decided",
        );
      return {
        entryId: k.id,
        title: redact(k.title),
        version: k.version,
        body: redact(k.body),
        verify: redact(k.verify),
        kind: k.kind,
        project: k.project,
        sources: k.sources.map((s: any) => ({ kind: s.kind, ref: s.ref })),
        bodyHash: digest({
          body: k.body,
          verify: k.verify,
          sources: k.sources,
          project: k.project,
        }),
      };
    },
    summary: (a, c) =>
      `${a.decision === "approve" ? "Approve" : "Reject"} knowledge proposal "${c.binding.title}"${context(c)}; kind: ${c.binding.kind}; project: ${c.binding.project ?? "(workspace)"}; content: ${c.binding.body}; verification: ${c.binding.verify}; sources: ${JSON.stringify(c.binding.sources)}`,
    execute: (a, c) => {
      const r: any = human(c).humanKnowledge(
        c.workspaceId,
        a.decision === "approve" ? "approve" : "archive",
        c.binding.entryId,
      );
      return { entryId: c.binding.entryId, status: r.status };
    },
  }),
  definition({
    name: "launch_agent",
    description:
      "Launch a new agent on an enrolled human-owned device using an allowed folder and safe permissions",
    schema: schema(
      {
        device: text(),
        name: text(40),
        harness: text(60),
        rootIndex: integer(0, 99, { default: 0 }),
        model: text(160),
      },
      ["device", "name", "harness"],
    ),
    validate: (a, c) => {
      const candidates = c.store
        .listDevices()
        .filter((d) => d.id === a.device || d.name === a.device);
      if (candidates.length > 1)
        return fail("Choose a unique enrolled device ID", {
          validDevices: candidates.map((d) => ({ id: d.id, name: d.name })),
        });
      const device = candidates[0];
      if (!device)
        return fail("Enrolled human-owned device not found", {
          validDevices: c.store.listDevices().map((d) => d.name),
        });
      const root = device.info.roots?.[a.rootIndex];
      if (!root)
        return fail("Choose an allowed folder index", {
          validRootIndexes: (device.info.roots ?? []).map((_r, i) => i),
        });
      if (a.harness === "custom")
        return fail("Custom commands are not a voice capability");
      const models = device.info.models?.[a.harness] ?? [];
      if (a.model && !models.includes(a.model))
        return fail("Choose a model already reported by the device", {
          validModels: models,
        });
      try {
        prepareHumanLaunch(human(c), c.store, device.id, {
          name: a.name,
          harness: a.harness,
          dir: root,
          model: a.model,
          workspace: c.workspaceId,
          permissions: "safe",
        });
      } catch (e) {
        return fail((e as Error).message);
      }
      return {
        deviceId: device.id,
        device: device.name,
        rootLabel: basename(root),
        deviceSnapshot: digest({
          roots: device.info.roots,
          harnesses: device.info.harnesses,
          models: device.info.models,
        }),
        name: a.name,
        harness: a.harness,
        model: a.model ?? null,
        rootIndex: a.rootIndex,
      };
    },
    summary: (a, c) =>
      `Launch ${a.name} with ${a.harness} (${a.model ?? "default model"}) on ${c.binding.device}, allowed folder ${a.rootIndex} (${c.binding.rootLabel}), with safe permissions${context(c)}`,
    execute: (a, c) => {
      const device = c.store.getDevice(c.binding.deviceId)!;
      const p = prepareHumanLaunch(human(c), c.store, device.id, {
        name: a.name,
        harness: a.harness,
        dir: device.info.roots![a.rootIndex],
        model: a.model,
        workspace: c.workspaceId,
        permissions: "safe",
      });
      const r = commitHumanLaunch(human(c), c.store, p);
      return {
        agent: r.agent,
        agentId: r.request.agentId,
        requestId: r.request.id,
      };
    },
  }),
  definition({
    name: "set_preview_required",
    description: "Set or clear a task visual-preview requirement",
    schema: schema({ task: text(), required: boolean() }, ["task", "required"]),
    validate: (a, c) => ({
      ...taskBinding(c, a.task),
      previewRequired: scopedTask(c, a.task).previewRequired,
    }),
    summary: (a, c) =>
      `${a.required ? "Require" : "Clear the requirement for"} a visual preview for ${c.binding.key}${context(c)}`,
    execute: (a, c) => {
      const t = human(c).setPreviewRequired(c.binding.taskId, a.required);
      return { taskId: t.id, taskKey: t.key };
    },
  }),
];
