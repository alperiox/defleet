import { test as bunTest } from "bun:test";

/**
 * Integration suites spawn git, bind HTTP servers and run the real CLI. Under fleet load the 5 s default kills a test
 * mid-operation; its still-running subprocess then writes into a temp dir the cleanup already removed ("cannot change
 * to .../repos/demo.git: No such file or directory"), which surfaces as an unhandled error in a later test. These tests
 * get an explicit 60 s budget. No assertion changes: only the time a legitimate operation is allowed to take.
 */
export const test = ((name: string, fn: any, timeout: any = 60_000) =>
  bunTest(name, fn, typeof timeout === "number" ? Math.max(timeout, 60_000) : timeout)) as typeof bunTest;
