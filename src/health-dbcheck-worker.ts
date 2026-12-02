// Runs PRAGMA quick_check on a read-only copy of the connection in its own thread: the scan reads the whole database file and must never stall the hub's event loop.
import { Database } from "bun:sqlite";
declare const self: Worker;
// Answers are "ok", "corrupt: <what sqlite said>" (the check ran and found damage) or "unavailable: <why>" (it could not run: locked, unreadable, ...).
self.onmessage = (e: MessageEvent<{ path: string }>) => {
  let text: string;
  try {
    const db = new Database(e.data.path, { readonly: true });
    try { const r = String((db.query("PRAGMA quick_check").get() as any)?.quick_check ?? "unknown"); text = r === "ok" ? "ok" : "corrupt: " + r; } finally { db.close(); }
  } catch (err) {
    const m = (err as Error).message;
    text = (/malformed|not a database|corrupt/i.test(m) ? "corrupt: " : "unavailable: ") + m.slice(0, 120);
  }
  self.postMessage(text);
};
