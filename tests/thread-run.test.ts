import { expect, test } from "bun:test";
import { absorbChunk, prependPage } from "../ui/thread-run.js";

// AGEN-99: the page keeps ONE contiguous run per thread. Chunks taken at different times may have a gap between them; the run must never join them.
const ids = (run: any) => run.msgs.map((m: any) => m.id);
const chunk = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i, thread: "t" }));

test("a chat that was whole, left, and then grew by more than the window: the old run is dropped and Load older is available again", () => {
  let run = absorbChunk(undefined, chunk(1, 10), true);               // a 10-message chat, the newest page reached the start: exhausted
  expect(run.exhausted).toBe(true);
  run = absorbChunk(run, chunk(111, 125), false);                      // 100 replies later the window starts at 111: nothing overlaps
  expect(ids(run)).toEqual(chunk(111, 125).map((m) => m.id)); expect(run.exhausted).toBe(false);   // no hole, and the button is back
});

test("overlapping chunks join; the run keeps its loaded history while the window moves forward", () => {
  let run = absorbChunk(undefined, chunk(50, 70), false);
  run = prependPage(run, chunk(20, 49), 50, true); expect(ids(run)[0]).toBe(20);
  run = absorbChunk(run, chunk(65, 80), false);                        // a refreshed window overlaps the run's top
  expect(ids(run)).toEqual(chunk(20, 80).map((m) => m.id)); expect(run.exhausted).toBe(false);
});

test("an older stale snapshot is ignored, and an older page whose anchor moved is dropped", () => {
  let run = absorbChunk(undefined, chunk(100, 120), false);
  expect(absorbChunk(run, chunk(80, 95), false)).toBe(run);            // older than the run and not overlapping: a stale state, not history
  const moved = absorbChunk(run, chunk(115, 130), false);              // the run starts at 100 and keeps it
  expect(prependPage(moved, chunk(60, 99), 90, true)).toBe(moved);    // asked for `before=90`, the run starts at 100: the page is not adjacent
  const joined = prependPage(moved, chunk(60, 99), 100, false);
  expect(ids(joined)[0]).toBe(60); expect(joined.exhausted).toBe(true);
});

test("a thread the server calls whole is exhausted, and stays so as the window grows", () => {
  let run = absorbChunk(undefined, chunk(1, 12), true);
  expect(run.exhausted).toBe(true);
  run = absorbChunk(run, chunk(10, 14), true); expect(ids(run)).toEqual(chunk(1, 14).map((m) => m.id)); expect(run.exhausted).toBe(true);
});

test("an empty chunk changes nothing", () => {
  const run = absorbChunk(undefined, chunk(1, 3), false);
  expect(absorbChunk(run, [], true)).toBe(run);
  // a chat with no messages yet is a valid EMPTY run, never undefined: callers read `.msgs` on whatever they stored
  const empty = absorbChunk(undefined, [], true);
  expect(empty.msgs).toEqual([]); expect(empty.exhausted).toBe(true);
  const first = absorbChunk(empty, chunk(1, 2), false, 1);                           // the first messages arrive into the empty run
  expect(first.msgs.map((m: any) => m.id)).toEqual([1, 2]); expect(first.exhausted).toBe(false);
});

// Messages change after they are first seen: delivery state (queued -> read) and signed attachment URLs. The fresher copy must win, and a stale snapshot applied again must not undo it.
const withState = (id: number, delivery: string, url: string) => ({ id, thread: "t", delivery, attachments: [{ id: "a" + id, url }] });

test("an overlapping message takes its fresh delivery state and attachment URL; a stale snapshot applied again does not undo it", () => {
  let run = absorbChunk(undefined, [withState(5, "queued", "/file?sig=old"), withState(6, "queued", "/file?sig=old6")], false, 1);      // state snapshot 1
  run = absorbChunk(run, [withState(5, "read", "/file?sig=new"), withState(6, "queued", "/file?sig=old6"), withState(7, "queued", "/f7")], false, 2);   // a fresher answer
  const m5 = (r: any) => r.msgs.find((m: any) => m.id === 5);
  expect(m5(run).delivery).toBe("read"); expect(m5(run).attachments[0].url).toBe("/file?sig=new");
  // the page re-applies the same OLD raw on every render (stamp 1): it must not bring "queued" back
  const again = absorbChunk(run, [withState(5, "queued", "/file?sig=old"), withState(6, "queued", "/file?sig=old6")], false, 1);
  expect(again).toBe(run); expect(m5(again).delivery).toBe("read");
  // and a newer page fetch beats an older state snapshot of the same message
  const fetched = absorbChunk(run, [withState(6, "received", "/file?sig=p6"), withState(7, "queued", "/f7")], false, 3);
  expect(fetched.msgs.find((m: any) => m.id === 6)!.delivery).toBe("received");
  expect(absorbChunk(fetched, [withState(6, "queued", "/file?sig=old6")], false, 2).msgs.find((m: any) => m.id === 6)!.delivery).toBe("received");
});

test("an unchanged overlapping chunk returns the same run; a thread the stale state calls whole does not mark a fresher paged run exhausted", () => {
  const run = absorbChunk(undefined, chunk(100, 110), false, 5);
  expect(absorbChunk(run, chunk(105, 110), false, 6)).toBe(run);                    // nothing new: the very same object, no re-render work
  const frozen = absorbChunk(undefined, chunk(1, 10), true, 1);                      // frozen state: whole, exhausted
  const paged = absorbChunk(frozen, chunk(111, 140), false, 2);                      // the newest page: disjoint and newer, so it starts over
  expect(paged.exhausted).toBe(false);
  expect(absorbChunk(paged, chunk(1, 10), true, 1).exhausted).toBe(false);          // the frozen snapshot applied again changes nothing
});
