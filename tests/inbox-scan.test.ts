// fix-r4 C1 regression: the inbox scan coalescing layer must not swallow notifications written
// while a scan is in flight. Converted from the R4 reproduction (deep-audit-r4 evidence
// plan-checklist/inbox-race.test.ts) into deterministic in-repo tests: a gated daemon refresh
// holds notify() mid-scan at a controlled scheduling point, and scan() calls stand in for the
// settle timer where a real directory watch would otherwise introduce timing guesses.
import * as fsp from "node:fs/promises";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotificationInbox } from "../server/inbox";
import { NotificationService, atomicJson, type Api } from "../server/notifications";

// Wrap readdir so a test can hold or fail one inbox scan deterministically; every other call stays real.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});
const readdirMock = () => vi.mocked(fsp.readdir);
afterEach(() => { readdirMock().mockClear(); });

const errno = (code: string) => Object.assign(new Error(`${code}: simulated directory failure`), { code });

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

async function registerPlan(project: string, agentId: string) {
  const path = join(project, `${agentId}.md`);
  const identity = { version: 1, agentId, planId: randomUUID(), path, createdAt: Date.now() };
  await writeFile(path, "# Plan\n- [ ] step");
  await atomicJson(`${path}.paseo-plan.json`, identity);
  return identity;
}
const message = (identity: Awaited<ReturnType<typeof registerPlan>>, requestId: string) =>
  ({ ...identity, event: "start" as const, requestId });
async function writeNotification(root: string, identity: Awaited<ReturnType<typeof registerPlan>>, requestId: string) {
  await atomicJson(join(root, "inbox", `${requestId}.json`), message(identity, requestId));
}
async function receipt(root: string, requestId: string): Promise<{ ok: boolean } | undefined> {
  try { return JSON.parse(await readFile(join(root, "receipts", `${requestId}.json`), "utf8")) as { ok: boolean }; }
  catch { return undefined; }
}
async function fixture(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const gated = gatedApi(project);
  const service = new NotificationService(join(root, "lifecycle.json"), gated.api);
  const notifySpy = vi.spyOn(service, "notify");
  const inbox = new NotificationInbox(root, service);
  return {
    root, project, service, inbox, notifySpy, ...gated,
    async dispose() { await inbox.dispose(); await service.dispose(); await rm(root, { recursive: true, force: true }); },
  };
}
const notifyCount = (f: { notifySpy: ReturnType<typeof vi.spyOn> }, requestId: string) =>
  f.notifySpy.mock.calls.filter((call: unknown[]) => (call[0] as { requestId?: string }).requestId === requestId).length;

describe("inbox scan coalescing (fix-r4 C1)", () => {
  it("delivers a notification written during an in-flight scan without waiting for the next event (R4 repro)", async () => {
    const f = await fixture("plan-inbox-race-");
    const a = await registerPlan(f.project, "agent-a");
    const b = await registerPlan(f.project, "agent-b");
    const scanSpy = vi.spyOn(f.inbox, "scan");
    try {
      await f.inbox.start(); // real fs.watch on the inbox directory
      const idA = randomUUID();
      await writeNotification(f.root, a, idA);
      await f.entered; // drain has readdir'd and is parked inside notify(A)
      const idB = randomUUID();
      await writeNotification(f.root, b, idB);
      // B's directory event has reached the coalescing layer: start + A's scan + B's scan.
      await expect.poll(() => scanSpy.mock.calls.length, { timeout: 4000 }).toBeGreaterThanOrEqual(3);
      f.release(); // A finishes; the round that saw only A ends here
      // Invariant I4.1: B is answered without any further notification arriving.
      await expect.poll(() => receipt(f.root, idB), { timeout: 4000 }).toMatchObject({ ok: true });
      expect(await receipt(f.root, idA)).toMatchObject({ ok: true });
      // Invariant I4.2: a further scan duplicates nothing.
      await f.inbox.scan();
      expect(notifyCount(f, idA)).toBe(1);
      expect(notifyCount(f, idB)).toBe(1);
    } finally { await f.dispose(); }
  }, 15000);

  it("a scan requested mid-flight waits for the round that covers its own notification", async () => {
    const f = await fixture("plan-inbox-join-");
    const a = await registerPlan(f.project, "agent-a");
    const b = await registerPlan(f.project, "agent-b");
    // No start(): directories exist and scans are driven directly, so no watch timing is involved.
    await mkdir(join(f.root, "inbox"), { recursive: true });
    await mkdir(join(f.root, "receipts"), { recursive: true });
    try {
      const idA = randomUUID();
      await writeNotification(f.root, a, idA);
      const scanA = f.inbox.scan();
      await f.entered; // the first round is parked inside notify(A), its readdir already done
      const idB = randomUUID();
      await writeNotification(f.root, b, idB);
      const scanB = f.inbox.scan(); // what the settle timer does when B's event arrives
      f.release();
      await scanA;
      await scanB; // must resolve only after a round that covered B
      expect(await receipt(f.root, idA)).toMatchObject({ ok: true });
      expect(await receipt(f.root, idB)).toMatchObject({ ok: true });
      expect(notifyCount(f, idA)).toBe(1);
      expect(notifyCount(f, idB)).toBe(1);
    } finally { await f.dispose(); }
  }, 15000);

  it("a concurrent burst during an in-flight scan yields exactly one receipt per notification", async () => {
    const f = await fixture("plan-inbox-burst-");
    const identities = [];
    for (let i = 0; i < 6; i++) identities.push(await registerPlan(f.project, `agent-${i}`));
    await mkdir(join(f.root, "inbox"), { recursive: true });
    await mkdir(join(f.root, "receipts"), { recursive: true });
    try {
      const ids = identities.map(() => randomUUID());
      for (let i = 0; i < 3; i++) await writeNotification(f.root, identities[i]!, ids[i]!);
      const first = f.inbox.scan();
      await f.entered; // round one is parked inside notify of the first notification
      for (let i = 3; i < 6; i++) await writeNotification(f.root, identities[i]!, ids[i]!);
      const joined = f.inbox.scan();
      f.release();
      await first;
      await joined;
      for (const id of ids) expect(await receipt(f.root, id)).toMatchObject({ ok: true });
      await f.inbox.scan(); // a later round must not re-deliver anything
      for (const id of ids) expect(notifyCount(f, id)).toBe(1);
    } finally { await f.dispose(); }
  }, 15000);

  it("dispose settles an in-flight scan, answers it, and later scans do no work", async () => {
    const f = await fixture("plan-inbox-dispose-");
    const a = await registerPlan(f.project, "agent-a");
    const b = await registerPlan(f.project, "agent-b");
    await mkdir(join(f.root, "inbox"), { recursive: true });
    await mkdir(join(f.root, "receipts"), { recursive: true });
    const inboxReads = () => readdirMock().mock.calls.filter(([p]) => String(p) === join(f.root, "inbox")).length;
    try {
      const idA = randomUUID();
      await writeNotification(f.root, a, idA);
      const scanP = f.inbox.scan();
      await f.entered; // notify(A) is in flight when dispose arrives (cancel during the wait)
      const disposed = f.inbox.dispose();
      f.release(); // the late success still settles before dispose resolves
      await expect(disposed).resolves.toBeUndefined();
      await scanP;
      expect(await receipt(f.root, idA)).toMatchObject({ ok: true });
      // Invariant I4.4: after dispose resolved there is no directory read and no delivery.
      const readsBefore = inboxReads();
      const idB = randomUUID();
      await writeNotification(f.root, b, idB);
      await expect(f.inbox.scan()).resolves.toBeUndefined();
      expect(await receipt(f.root, idB)).toBeUndefined();
      expect(inboxReads()).toBe(readsBefore);
    } finally { await f.dispose(); }
  }, 15000);

  it("dispose resolves even when the in-flight scan fails; the failure belongs to the scan caller", async () => {
    const f = await fixture("plan-inbox-fail-");
    await mkdir(join(f.root, "inbox"), { recursive: true });
    await mkdir(join(f.root, "receipts"), { recursive: true });
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { entered = resolve; });
    let fail!: (error: unknown) => void;
    const hang = new Promise<string[]>((_, reject) => { fail = reject; });
    try {
      readdirMock().mockImplementationOnce((() => { entered(); return hang; }) as unknown as typeof fsp.readdir);
      const scanP = f.inbox.scan();
      scanP.catch(() => {}); // keep the rejection handled until it is asserted below
      await gate; // the scan is parked inside readdir
      const disposed = f.inbox.dispose(); // dispose must wait for it, not inherit its failure
      fail(errno("EACCES"));
      await expect(disposed).resolves.toBeUndefined();
      await expect(scanP).rejects.toThrow(/EACCES/); // the scan caller owns the failure
      await expect(f.inbox.scan()).resolves.toBeUndefined();
    } finally { await f.dispose(); }
  }, 15000);
});