import { existsSync } from "node:fs";
import { join } from "node:path";
import { canDownloadArtifact, viewableHtml } from "./artifacts";
import { classifyLink, probeLink } from "./linkcheck";
import type { Hub } from "./hub";
import type { Agent, Artifact } from "./store";

const presentable = (hub: Hub, file: Artifact) => viewableHtml(file) &&
  existsSync(join(hub.dataDir, "artifacts", file.id));

export async function present(hub: Hub, agent: Agent, input: { artifact_id?: string; artifact_ids?: string[]; url?: string; title?: string }) {
  if (hub.isExternal(agent) || agent.quarantined) {
    if (input.url !== undefined) return { status: "refused", reason: "Present is available only to trusted team agents." };
    throw Error("Present is available only to trusted team agents.");
  }
  if (input.url !== undefined) {
    if (input.artifact_id !== undefined || input.artifact_ids !== undefined)
      throw Error("Present either files (artifact_id/artifact_ids) or a web link (url), not both.");
    return await presentUrl(hub, agent, input);
  }
  if ((input.artifact_id === undefined) === (input.artifact_ids === undefined))
    throw Error("Supply artifact_id, artifact_ids or url.");
  const ids = input.artifact_ids ?? [input.artifact_id!];
  if (!ids.length || ids.length > 10 || new Set(ids).size !== ids.length)
    throw Error("Present one to ten distinct HTML files.");
  const files = ids.map(id => {
    const file = hub.store.getArtifact(id);
    if (!file || !canDownloadArtifact(hub, agent, file) || !presentable(hub, file))
      throw Error("Each file must be readable agent-uploaded HTML.");
    return file;
  });
  const firstTask = files[0].taskId;
  const taskId = firstTask && files.every(file => file.taskId === firstTask) ? firstTask : null;
  const title = input.title?.replace(/\s+/g, " ").trim() || null;
  const label = `${agent.name} wants to show you ${ids.length} ${ids.length === 1 ? "file" : "files"}`;
  const uploads = files.filter(file => file.uploadedBy === agent.id && file.messageId == null && !file.taskId).map(file => file.id);
  const staged = hub.stageHumanEffects(() => hub.store.db.transaction(() => {
    const message = hub.say(agent, "dm:human", label, uploads, undefined, label);
    hub.store.addPresentation(message.id, taskId, title, ids);
    return { id: message.id, count: ids.length, taskId };
  })());
  staged.commit();
  return staged.value;
}

/** present {url, title?}: open a web page in the viewer pane. Local/private/non-web links are refused
 * with the reason; a public link is sent to the human as a message, which the UI turns into a Show button. */
async function presentUrl(hub: Hub, agent: Agent, input: { url?: string; title?: string }) {
  const step = classifyLink(input.url ?? "");
  if (step.kind === "refused") return { status: "refused", reason: step.reason ?? "Only an http(s) web address can be shown." };
  if (step.kind === "local") return { status: "refused", reason: step.reason ?? "This address is only reachable from the agent's machine." };
  // The site is reachable from the hub; ask it about framing so the human sees a good fallback immediately.
  const probe = await probeLink(step.url!).catch(() => ({ frameable: false, reason: "site unreachable from the hub" }));
  const title = input.title?.replace(/\s+/g, " ").replace(/[\[\]]/g, "").trim().slice(0, 120) || null;
  const label = `${agent.name} wants to show you a web page`;
  const text = title ? `[${title}](${step.url})` : step.url!;
  const staged = hub.stageHumanEffects(() => hub.store.db.transaction(() => {
    const message = hub.say(agent, "dm:human", text, [], undefined, label);
    return { id: message.id, status: "sent", url: step.url, title, frameable: probe.frameable, reason: probe.reason };
  })());
  staged.commit();
  return staged.value;
}

export function presentationDetails(hub: Hub, id: number, signedUrl: (id: string) => string) {
  const presentation = hub.store.presentation(id);
  if (!presentation) return null;
  const files = [];
  for (const fileId of presentation.files) {
    const file = hub.store.getArtifact(fileId);
    if (!file || !presentable(hub, file)) return null;
    files.push({ id: file.id, name: file.name, url: signedUrl(file.id) });
  }
  const { files: _fileIds, ...summary } = presentation;
  return { ...summary, files };
}
