// fix-r4 rework (master review): the failure path must keep the delivery invariant I4.1 closed,
// and coalesced scan requests must not cascade into extra rounds.
//  - A failed scan round is an explicit event driving bounded-backoff rescans (SETTLE_MS doubling,
//    capped at FALLBACK_INTERVAL_MS, reset by a successful round) until a round succeeds or the
//    inbox is disposed; no new directory event is needed.
//  - Logs are throttled: one failure line per continuous failure streak plus one recovery line.
//  - Joiners wait on request/completion counters for the round that covers their own request and
//    never start a scan themselves, so a burst of M requests costs at most two drain rounds.
// Failure injection is deterministic (mocked readdir, or receipt rename gated on the inbox round
// counter); the only real-time waits are bounded polls and the production backoff itself.
import * as fsp from "node:fs/promises";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotificationInbox } from "../server/inbox";
import { NotificationService, atomicJson, type Api } from "../server/notifications";

// Wrap readdir/rename so a test can fail one scan round deterministically; every other call stays real.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir), rename: vi.fn(actual.rename) };
});
const readdirMock = () => vi.mocked(fsp.readdir);
const renameMock = () => vi.mocked(fsp.rename);
afterEach(async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  readdirMock().mockReset(); renameMock().mockReset();
  // Restore the real implementations explicitly, independent of mockReset semantics.
  readdirMock().mockImplementation(actual.readdir); renameMock().mockImplementation(actual.rename);
});

const errno = (code: string) => Object.assign(new Error(`${code}: simulated filesystem failure`), { code });

/**
 * A daemon double shaped like the real SDK contract (agents.ref(id).refresh()). The first refresh
 * parks on a gate the test releases, holding service.notify() inside an in-flight drain; later
 * refreshes answer at once. `entered` resolves when the gated refresh is actually reached.
 */
function gatedApi(project: string) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let first = true;
  const api = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (first) { first = false; entered(); await gate; }
          return { agent: { id, cwd: project, workspaceId: "w", archivedAt: null } };
        },
      }),
    },
  } as unknown as Api;
  return { api, release: () => release(), entered: enteredPromise };
}
function liveApi(project: string): Api {
  return { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { id, cwd: project, workspaceId: "w", archivedAt: null } }) }) } } as unknown as Api;
}
async function registerPlan(project: string, agentId: string) {
  const path = join(project, `${agentId}.md`);
  const identity = { version: 1, agentId, planId: randomUUID(), path, createdAt: Date.now() };
  await writeFile(path, "# Plan\n- [ ] step");
  await atomicJson(`${path}.paseo-plan.json`, identity);
  return identity;
}
async function writeNotification(root: string, identity: Awaited<ReturnType<typeof registerPlan>>, requestId: string) {
  await atomicJson(join(root, "inbox", `${requestId}.json`), { ...identity, event: "start", requestId });
}
async function receipt(root: string, requestId: string): Promise<{ ok: boolean } | undefined> {
  try { return JSON.parse(await readFile(join(root, "receipts", `${requestId}.json`), "utf8")) as { ok: boolean }; }
  catch { return undefined; }
}
/** A fresh root with project/inbox/receipts directories, owned by the test. */
async function mkroot(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  await mkdir(join(root, "inbox"), { recursive: true });
  await mkdir(join(root, "receipts"), { recursive: true });
  return { root, project };
}
function attach(root: string, project: string, api: Api) {
  const service = new NotificationService(join(root, "lifecycle.json"), api);
  const notifySpy = vi.spyOn(service, "notify");
  const inbox = new NotificationInbox(root, service);
  const inboxReads = () => readdirMock().mock.calls.filter(([p]) => String(p) === join(root, "inbox")).length;
  return {
    root, project, service, inbox, notifySpy, inboxReads,
    async dispose() { await inbox.dispose(); await service.dispose(); await rm(root, { recursive: true, force: true }); },
  };
}
async function setup(prefix: string) {
  const { root, project } = await mkroot(prefix);
  return attach(root, project, liveApi(project));
}
const notifyCount = (spy: ReturnType<typeof vi.spyOn>, requestId: string) =>
  spy.mock.calls.filter((call: unknown[]) => (call[0] as { requestId?: string }).requestId === requestId).length;
const failureLines = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.filter((call: unknown[]) => String(call[0]).includes("[plan-checklist] inbox:")).length;
const recoveryLines = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.filter((call: unknown[]) => String(call[0]).includes("扫描已恢复")).length;

describe("inbox scan failure recovery and round coalescing (fix-r4 rework, C1/C6)", () => {
  it("a failed round is rescanned with backoff until the notification is answered, without any new event", async () => {
    const f = await setup("plan-inbox-retry-");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const a = await registerPlan(f.project, "agent-a");
    try {
      await f.inbox.start(); // healthy real watch; the initial scan reads the empty inbox once
      readdirMock().mockImplementationOnce(async () => { throw errno("EACCES"); });
      const idA = randomUUID();
      await writeNotification(f.root, a, idA); // the only event; its scan round fails once
      // Invariant I4.1 on the failure path: the backoff retry answers A without another notification.
      await expect.poll(() => receipt(f.root, idA), { timeout: 4000 }).toMatchObject({ ok: true });
      expect(notifyCount(f.notifySpy, idA)).toBe(1);
      expect(f.inboxReads()).toBe(3); // start + failed round + successful retry, nothing more
      expect(failureLines(error)).toBe(1);
      expect(recoveryLines(log)).toBe(1);
      await f.inbox.scan(); // a later round duplicates nothing
      expect(notifyCount(f.notifySpy, idA)).toBe(1);
    } finally {
      error.mockRestore(); log.mockRestore();
      await f.dispose();
    }
  }, 15000);

  it("continuous failures log once, keep retrying with bounded backoff, and dispose stops all scheduling", async () => {
    const f = await setup("plan-inbox-streak-");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stamps: number[] = [];
    let failing = true;
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    readdirMock().mockImplementation((async (p: unknown) => {
      if (String(p) === join(f.root, "inbox")) {
        stamps.push(Date.now());
        if (failing) throw errno("EACCES");
      }
      return real.readdir(p as string);
    }) as unknown as typeof fsp.readdir);
    try {
      const scanP = f.inbox.scan();
      scanP.catch(() => {}); // the first attempt's failure belongs to this caller; the inbox keeps retrying
      // Several backoff rounds happen with no new event and no new scan() call.
      await expect.poll(() => stamps.length, { timeout: 6000 }).toBeGreaterThanOrEqual(4);
      expect(failureLines(error)).toBe(1); // throttled: one line for the whole streak
      expect(recoveryLines(log)).toBe(0);
      const gaps = stamps.slice(1).map((t, i) => t - stamps[i]!);
      for (const gap of gaps) expect(gap).toBeLessThanOrEqual(1000 + 300); // capped at FALLBACK_INTERVAL_MS
      expect(Math.max(...gaps)).toBeGreaterThanOrEqual(150); // the backoff actually grows

      const disposed = f.inbox.dispose();
      await expect(disposed).resolves.toBeUndefined();
      const readsAtDispose = stamps.length;
      await new Promise(resolve => setTimeout(resolve, 1200)); // longer than the capped backoff
      expect(stamps.length).toBe(readsAtDispose); // no scheduling and no I/O after dispose
      await expect(f.inbox.scan()).resolves.toBeUndefined();
      expect(stamps.length).toBe(readsAtDispose);
    } finally {
      failing = false;
      error.mockRestore(); log.mockRestore();
      await f.dispose();
    }
  }, 20000);

  it("a failed receipt write is retried until exactly one receipt exists", async () => {
    const f = await setup("plan-inbox-receipt-retry-");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const a = await registerPlan(f.project, "agent-a");
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    // Fail every receipt rename while the notification's first processing round is the latest inbox
    // read (start's initial scan is read 1, the notification round is read 2); the backoff retry is
    // read 3 and passes. Gating on the round counter keeps the injection deterministic on every
    // platform: on Windows atomicText's own bounded rename retries all fail inside round one.
    renameMock().mockImplementation((async (src: unknown, dest: unknown) => {
      if (String(dest).includes("receipts") && f.inboxReads() <= 2) throw errno("EACCES");
      return real.rename(src as string, dest as string);
    }) as unknown as typeof fsp.rename);
    try {
      await f.inbox.start();
      const idA = randomUUID();
      await writeNotification(f.root, a, idA);
      await expect.poll(() => receipt(f.root, idA), { timeout: 4000 }).toMatchObject({ ok: true });
      // The notification is re-processed once because its receipt never committed in round one.
      expect(notifyCount(f.notifySpy, idA)).toBe(2);
      expect(failureLines(error)).toBe(1);
      expect(recoveryLines(log)).toBe(1);
      expect(f.inboxReads()).toBe(3);
      const receipts = await real.readdir(join(f.root, "receipts"));
      expect(receipts.filter(name => name === `${idA}.json`)).toHaveLength(1);
    } finally {
      error.mockRestore(); log.mockRestore();
      await f.dispose();
    }
  }, 15000);

  it("a burst of M concurrent scan requests costs at most two drain rounds", async () => {
    const { root, project } = await mkroot("plan-inbox-rounds-");
    const gated = gatedApi(project);
    const f = attach(root, project, gated.api);
    const a = await registerPlan(f.project, "agent-a");
    try {
      const idA = randomUUID();
      await writeNotification(f.root, a, idA);
      const first = f.inbox.scan();
      await gated.entered; // round one is parked inside notify(A)
      const joiners = Array.from({ length: 8 }, () => f.inbox.scan()); // M coalesced requests, no new files
      gated.release();
      await first;
      await Promise.all(joiners);
      expect(await receipt(f.root, idA)).toMatchObject({ ok: true });
      expect(notifyCount(f.notifySpy, idA)).toBe(1);
      // One round for the initiator plus one covering round for the whole burst — never one per joiner.
      expect(f.inboxReads()).toBeLessThanOrEqual(2);
      expect(f.inboxReads()).toBeGreaterThanOrEqual(1);
    } finally { await f.dispose(); }
  }, 15000);

  it("a joiner arriving during a failing round is answered by the backoff retry, not rejected", async () => {
    const f = await setup("plan-inbox-join-fail-");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const a = await registerPlan(f.project, "agent-a");
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { entered = resolve; });
    let fail!: (error: unknown) => void;
    const hang = new Promise<string[]>((_, reject) => { fail = reject; });
    try {
      const idA = randomUUID();
      await writeNotification(f.root, a, idA);
      readdirMock().mockImplementationOnce((() => { entered(); return hang; }) as unknown as typeof fsp.readdir);
      const first = f.inbox.scan();
      first.catch(() => {}); // the round's failure belongs to its initiator
      await gate; // round one is parked inside readdir
      const joiner = f.inbox.scan(); // arrives while the round that will fail is in flight
      joiner.catch(() => {});
      fail(errno("EACCES"));
      await expect(first).rejects.toThrow(/EACCES/);
      // The retry round covers the joiner's request: it resolves once that round succeeds.
      await expect(joiner).resolves.toBeUndefined();
      expect(await receipt(f.root, idA)).toMatchObject({ ok: true });
      expect(notifyCount(f.notifySpy, idA)).toBe(1);
      expect(failureLines(error)).toBe(1);
      expect(recoveryLines(log)).toBe(1);
    } finally {
      error.mockRestore(); log.mockRestore();
      await f.dispose();
    }
  }, 15000);

  it("after a recovery the next failure streak logs again, once per streak", async () => {
    const f = await setup("plan-inbox-streak-reset-");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      readdirMock().mockImplementationOnce(async () => { throw errno("EACCES"); });
      await expect(f.inbox.scan()).rejects.toThrow(/EACCES/);
      await expect.poll(() => recoveryLines(log), { timeout: 4000 }).toBe(1);
      expect(failureLines(error)).toBe(1);
      readdirMock().mockImplementationOnce(async () => { throw errno("EBUSY"); });
      await expect(f.inbox.scan()).rejects.toThrow(/EBUSY/);
      await expect.poll(() => recoveryLines(log), { timeout: 4000 }).toBe(2);
      expect(failureLines(error)).toBe(2);
    } finally {
      error.mockRestore(); log.mockRestore();
      await f.dispose();
    }
  }, 15000);
});
