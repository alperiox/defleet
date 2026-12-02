// AGEN-148: a zombie (a killed child nobody reaped; in a container with no init process nothing ever does) is dead, not "still running".
import { test, expect } from "bun:test";
import { spawn } from "node:child_process";
import { liveGroup, groupMembersState, processState } from "../cli/fleet";

test("a process group with only zombies left counts as stopped; one live member keeps it running", () => {
  expect(liveGroup(true, [{ pid: 10, state: "Z" }, { pid: 11, state: "Z+" }])).toBe(false);
  expect(liveGroup(true, [{ pid: 10, state: "Z" }, { pid: 11, state: "S" }])).toBe(true);
  expect(liveGroup(true, [{ pid: 10, state: "R" }])).toBe(true);
  expect(liveGroup(true, [{ pid: 10, state: "T" }])).toBe(true);        // a stopped (suspended) process is alive
  expect(liveGroup(false, [{ pid: 10, state: "S" }])).toBe(false);      // the signal says nothing is there
  expect(liveGroup(true, [])).toBe(true);                               // members unreadable (no ps, no /proc): trust the signal
});

test("a real zombie in a real process group is seen as a zombie, and its live leader is not", async () => {
  // `true &` exits at once and its parent (the exec'd sleep) never reaps it: a zombie in the leader's group, while the leader runs.
  const leader = spawn("sh", ["-c", "true & exec sleep 30"], { detached: true, stdio: "ignore" });
  try {
    let members: { pid: number; state: string }[] = [];
    for (let i = 0; i < 40; i++) { members = groupMembersState(leader.pid!); if (members.some((m) => m.state.startsWith("Z"))) break; await Bun.sleep(50); }
    expect(members.some((m) => m.pid === leader.pid && !m.state.startsWith("Z"))).toBe(true);
    expect(members.some((m) => m.state.startsWith("Z"))).toBe(true);
    expect(processState(leader.pid!)).not.toMatch(/^Z/);
    const zombie = members.find((m) => m.state.startsWith("Z"))!;
    expect(processState(zombie.pid)).toMatch(/^Z/);
    expect(liveGroup(true, members)).toBe(true);                       // the leader is alive
    expect(liveGroup(true, members.filter((m) => m.pid !== leader.pid))).toBe(false);   // without the leader only the zombie is left
  } finally { try { process.kill(-leader.pid!, "SIGKILL"); } catch {} }
});
