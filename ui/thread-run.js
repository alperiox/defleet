// A chat as the page shows it: ONE contiguous run of messages per thread (AGEN-99).
// /api/state carries the newest messages of a thread, "Load older" and the newest-page fetch bring more. Each of those is a contiguous chunk, but chunks
// taken at different times can have a gap between them (100 messages arrived while the chat was closed). A run only ever grows by a chunk it can PROVE
// is adjacent: one that overlaps it, or an older page loaded with `before` equal to the run's first message. A newer chunk that overlaps nothing replaces
// the run (the old messages are reachable again through "Load older"); a stale chunk older than the run is ignored. So the page can never show a gap
// while "Load older" is switched off.

/** A contiguous suffix received from the server (ascending ids). `run` is { msgs, exhausted, stamps } or undefined. Returns the new run.
 * `stamp` orders the sources by when they were received (a later state or page has a larger one). For a message both have, the fresher copy wins: delivery state and signed
 * attachment URLs change after a message is first seen, and a stale snapshot applied again must not overwrite what a later fetch brought. */
export function absorbChunk(run, chunk, reachedStart = false, stamp = 0) {
  const stamps = (chunk) => new Map(chunk.map((m) => [m.id, stamp]));
  // An empty chunk (a chat with no messages yet) is a valid, empty run: never undefined, so callers can always read `.msgs`.
  if (!chunk.length) return run ?? { msgs: [], exhausted: reachedStart, stamps: new Map() };
  if (!run || !run.msgs.length) return { msgs: chunk.slice(), exhausted: reachedStart, stamps: stamps(chunk) };
  const have = new Map(run.msgs.map((m) => [m.id, m]));
  if (chunk.some((m) => have.has(m.id))) {                                   // overlap: both contiguous, so the union is contiguous
    const nextStamps = new Map(run.stamps), byId = new Map(have);
    let changed = false;
    for (const m of chunk) {
      if (!byId.has(m.id)) { byId.set(m.id, m); nextStamps.set(m.id, stamp); changed = true; }
      else if (stamp > (run.stamps.get(m.id) ?? 0) && JSON.stringify(byId.get(m.id)) !== JSON.stringify(m)) { byId.set(m.id, m); nextStamps.set(m.id, stamp); changed = true; }
    }
    const merged = [...byId.values()].sort((a, b) => a.id - b.id);
    const exhausted = run.exhausted || (reachedStart && merged[0].id === chunk[0].id);
    return changed || exhausted !== run.exhausted ? { msgs: merged, exhausted, stamps: nextStamps } : run;
  }
  if (chunk[0].id > run.msgs[run.msgs.length - 1].id) return { msgs: chunk.slice(), exhausted: reachedStart, stamps: stamps(chunk) };    // newer, not provably adjacent: start over from the newest
  return run;                                                                  // older than the run and not anchored: a stale snapshot, ignored
}

/** An older page asked for with `before = anchor`. It joins the run only if the run still starts at `anchor`. */
export function prependPage(run, page, anchor, hasMore, stamp = 0) {
  if (!run || !run.msgs.length || run.msgs[0].id !== anchor) return run;     // the run moved while the request was in flight: drop the page
  const have = new Set(run.msgs.map((m) => m.id)), fresh = page.filter((m) => !have.has(m.id));
  const stamps = new Map(run.stamps); for (const m of fresh) stamps.set(m.id, stamp);
  return { msgs: [...fresh, ...run.msgs], exhausted: !hasMore, stamps };
}
