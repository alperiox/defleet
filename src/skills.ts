import type { Database } from "bun:sqlite";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scanSecret } from "./knowledge";

export type SkillScope = "all" | string[];
export type SkillStatus = "draft" | "proposed" | "active" | "archived";
export interface SkillFields { name: string; description: string; owner: string; body: string; scope: SkillScope }
type Skill = SkillFields & { id: string; status: SkillStatus; verified: boolean; issues: string[]; updatedAt: number; lastUsedAt: number | null };
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const BODY_BYTES = 16 * 1024;
const toSkill = (r: any): Skill => ({
  id: r.id, name: r.name, description: r.description, owner: r.owner, body: r.body, scope: JSON.parse(r.scope),
  status: r.status, verified: !JSON.parse(r.issues).length, issues: JSON.parse(r.issues), updatedAt: r.updated_at, lastUsedAt: r.last_used_at,
});

export function skillStore(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS fleet_skills (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT UNIQUE, description TEXT NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL,
    scope TEXT NOT NULL, status TEXT NOT NULL, issues TEXT NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER);
    CREATE TABLE IF NOT EXISTS fleet_skill_versions (
      skill_id TEXT NOT NULL, version INTEGER NOT NULL, snapshot TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(skill_id, version));`);

  function current(id: string) {
    return db.query("SELECT * FROM fleet_skills WHERE id = ? OR name_key = ? ORDER BY id = ? DESC LIMIT 1").get(id, id, id);
  }
  function normalize(input: Partial<SkillFields>): SkillFields {
    const string = (value: unknown) => typeof value === "string" ? value.trim() : "";
    const body = typeof input.body === "string" ? input.body : "";
    if (Buffer.byteLength(body) > 64 * 1024) throw Error("Skill submission exceeds 64 KiB.");
    const fields = [input.name, input.description, input.owner];
    if (fields.some(value => typeof value === "string" && Buffer.byteLength(value) > 1024) ||
        (Array.isArray(input.scope) && (input.scope.length > 128 || input.scope.some(s => typeof s === "string" && s.length > 128))))
      throw Error("Skill metadata is oversized.");
    const scope = input.scope === "all" ? "all" : Array.isArray(input.scope) ? [...new Set(input.scope)] : [];
    return { name: string(input.name), description: string(input.description), owner: string(input.owner), body, scope };
  }
  function check(fields: SkillFields, id: string) {
    const { name, description, owner, body, scope } = fields;
    const issues: string[] = [];
    let key: string | null = name;
    if (!NAME.test(name) || name.length > 28) { issues.push("Use a unique lowercase name of at most 28 characters, with hyphens between words."); key = null; }
    else if (db.query("SELECT 1 FROM fleet_skills WHERE name_key = ? AND id != ?").get(name, id)) {
      issues.push("That skill name is already reserved."); key = null;
    }
    if (!description || /[\t\r\n\u2028\u2029]/.test(description) || Buffer.byteLength(description) > 64)
      issues.push("A one-line description of at most 64 UTF-8 bytes is required.");
    if (!owner || /[\t\r\n]/.test(owner) || Buffer.byteLength(owner) > 128) issues.push("A valid owner is required.");
    if (!body.trim() || Buffer.byteLength(body) > BODY_BYTES) issues.push("Markdown body is required and may contain at most 16 KiB.");
    if (scope !== "all" && (!scope.length || scope.length > 64 || scope.some(workspace =>
      typeof workspace !== "string" || !db.query("SELECT 1 FROM workspaces WHERE id = ?").get(workspace))))
      issues.push("Choose all or valid workspace IDs.");
    for (const value of [name, description, owner, body]) {
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)) {
        issues.push("Control characters are not allowed."); break;
      }
    }
    try { for (const value of [name, description, owner, body]) scanSecret(value); }
    catch { issues.push("Potential secret detected."); }
    return { key, issues };
  }
  function recheck(row: any): Skill {
    const skill = toSkill(row), { issues } = check(skill, skill.id);
    if (Array.isArray(skill.scope)) {
      skill.scope = skill.scope.filter(id => !db.query("SELECT 1 FROM workspaces WHERE id=? AND deleted_at IS NOT NULL").get(id));
      if (!skill.scope.length && skill.status === "active") skill.status = "archived";
    }
    // Include earlier save errors until a human submits a revision; a current scanner can add failures.
    if (issues.length) return { ...skill, verified: false, issues: [...new Set([...skill.issues, ...issues])] };
    return skill;
  }
  function save(id: string, fields: SkillFields, status: SkillStatus, actor: string, versioned: boolean) {
    return db.transaction(() => {
      const { key, issues } = check(fields, id), now = Date.now();
      db.run(`INSERT INTO fleet_skills (id,name,name_key,description,owner,body,scope,status,issues,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,name_key=excluded.name_key,
        description=excluded.description,owner=excluded.owner,body=excluded.body,scope=excluded.scope,status=excluded.status,
        issues=excluded.issues,updated_at=excluded.updated_at`,
        [id, fields.name, key, fields.description, fields.owner, fields.body, JSON.stringify(fields.scope), status, JSON.stringify(issues), now]);
      if (versioned) db.run(`INSERT INTO fleet_skill_versions SELECT ?, COALESCE(MAX(version),0)+1, ?, ?, ?
        FROM fleet_skill_versions WHERE skill_id = ?`, [id, JSON.stringify({ ...fields, status }), actor, now, id]);
      return recheck(current(id));
    })();
  }
  function visible(workspace: string) {
    return db.query("SELECT * FROM fleet_skills WHERE status = 'active' AND name_key IS NOT NULL ORDER BY name_key").all()
      .map(recheck).filter(s => s.verified && (s.scope === "all" || s.scope.includes(workspace)));
  }
  return {
    skillList() { return db.query("SELECT * FROM fleet_skills ORDER BY name, id").all().map(recheck); },
    skillByRef(ref: string) { const row = current(ref); return row ? recheck(row) : null; },
    skillExportName(ref: string) {
      const row = current(ref) as { status: string; name_key: string | null } | null;
      return row?.status === "active" ? row.name_key : null;
    },
    createSkillDraft(input: Partial<SkillFields>) {
      return save(crypto.randomUUID(), normalize(input), "draft", "human", false);
    },
    proposeSkill(input: Partial<SkillFields>, actor: string) {
      return save(crypto.randomUUID(), normalize(input), "proposed", actor, false);
    },
    changeSkill(ref: string, action: "publish" | "edit" | "archive" | "restore", input: Partial<SkillFields>, actor: string, version?: number, requireVerified = false) {
      const row = current(ref);
      if (!row) throw Error("No such skill.");
      const previous = toSkill(row);
      if (action === "publish" && previous.status !== "proposed" && previous.status !== "draft")
        throw Error("Only draft or proposed skills can be published.");
      const checked = (fields: SkillFields) => {
        if (requireVerified) {
          const { issues } = check(fields, previous.id);
          if (issues.length) throw Error(issues.join(" "));
        }
        return fields;
      };
      if (action === "restore") {
        const stored = db.query("SELECT snapshot FROM fleet_skill_versions WHERE skill_id=? AND version=?").get(previous.id, version ?? 0) as { snapshot: string } | null;
        if (!stored) throw Error("No such skill version.");
        return save(previous.id, checked(normalize(JSON.parse(stored.snapshot))), "active", actor, true);
      }
      const status = action === "publish" ? "active" : action === "archive" ? "archived" : previous.status;
      return save(previous.id, checked(normalize({ ...previous, ...input })), status, actor, true);
    },
    skillVersions(ref: string) {
      const row = current(ref) as { id: string } | null;
      if (!row) return null;
      const versions = db.query("SELECT version,snapshot,actor,at FROM fleet_skill_versions WHERE skill_id=? ORDER BY version DESC").all(row.id) as
        { version: number; snapshot: string; actor: string; at: number }[];
      return versions.map(v => ({ version: v.version, ...JSON.parse(v.snapshot), actor: v.actor, at: v.at }));
    },
    visibleSkillNames(workspace: string) { return visible(workspace).map(({ name, description }) => ({ name, description })); },
    getVisibleSkill(workspace: string, name: string) {
      const row = db.query("SELECT * FROM fleet_skills WHERE name_key = ? AND status = 'active'").get(name);
      if (!row) return null;
      const skill = recheck(row);
      if (!skill.verified || (skill.scope !== "all" && !skill.scope.includes(workspace))) return null;
      db.run("UPDATE fleet_skills SET last_used_at = ? WHERE id = ?", [Date.now(), skill.id]);
      return skill.body;
    },
  };
}

/** Update the on-disk active export without creating a partially written Markdown file. */
export function exportSkill(dataDir: string, skill: Skill, previousName?: string | null): boolean {
  const dir = join(dataDir, "skills");
  const active = (s: Skill) => s.status === "active" && s.verified && NAME.test(s.name);
  let temp: string | undefined;
  try {
    if (!dataDir) return false;
    if (previousName && NAME.test(previousName) && (!active(skill) || previousName !== skill.name))
      rmSync(join(dir, previousName + ".md"), { force: true });
    if (!active(skill)) return true;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    temp = join(dir, "." + crypto.randomUUID() + ".tmp");
    writeFileSync(temp, skill.body.endsWith("\n") ? skill.body : skill.body + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, join(dir, skill.name + ".md"));
    return true;
  } catch { return false; }
  finally { if (temp) { try { rmSync(temp, { force: true }); } catch {} } }
}
