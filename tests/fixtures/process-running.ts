// AGEN-148: "is this process still running?" for tests. process.kill(pid, 0) says yes for a zombie (a killed process nobody reaped), and in a container
// with no init process nothing ever reaps one, so a test that waits for kill(pid, 0) to throw can never pass there. A zombie is a stopped process.
import { processState } from "../../cli/fleet";
export const running = (pid: number): boolean => {
  try { process.kill(pid, 0); } catch { return false; }
  return !(processState(pid) ?? "").startsWith("Z");
};
