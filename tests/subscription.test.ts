import * as fs from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { createPlanChecklistServer } from "../index.server";
import { NotificationService, atomicJson, type Api } from "../server/notifications";
import type { PlanView } from "../shared/contracts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, watchFile: vi.fn(actual.watchFile), unwatchFile: vi.fn(actual.unwatchFile) };
});

type HookFn = (...args: any[]) => any;
const VIEW = "plan-checklist.view", CONTROL = "plan-checklist.control";

/** `lookup` lets a test decide per session what the daemon answers when asked about it. */
function createHarness(project: string, lookup?: (id: string) => Promise<unknown>) {
  const hooks = new Map<string, HookFn>(), handlers = new Map<string, HookFn>();
  const server = {
    addHook(name: string, fn: HookFn) { hooks.set(name, fn); return () => hooks.delete(name); },
    handle(contract: { name: string }, fn: HookFn) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext;
  const refresh = (id: string) => lookup ? lookup(id) : Promise.resolve({ agent: { id, cwd: project, workspaceId: "ws-1", archivedAt: null } });
  const api = { agents: { ref: (id: string) => ({ refresh: () => refresh(id) }) } } as unknown as Api;
  return { hooks, handlers, server, api };
}

const CONTROL_CALL = (f: { handlers: Map<string, HookFn>; api: Api }, agentId: string, action: "get" | "refresh" | "close" = "get") =>
  f.handlers.get(CONTROL)!({ agentId, action }, { paseo: f.api }) as Promise<PlanView>;
/** What Paseo does when a reopened session starts its next turn. */
const NEXT_TURN = (f: { hooks: Map<string, HookFn>; api: Api }, agentId: string) =>
  f.hooks.get("agent.turn.before")!({ agent: { id: agentId } }, { paseo: f.api }) as Promise<void>;
const CLOSED = (f: { hooks: Map<string, HookFn> }, agentId: string) =>
  f.hooks.get("agent.close.after")!({ agent: { id: agentId } }) as Promise<void>;
const watchCount = (path: string) => vi.mocked(fs.watchFile).mock.calls.filter(([watched]) => watched === path).length;
const ledgerText = async () => readFile(join(process.env.PASEO_HOME!, "plugin-settings", "plan-checklist", "lifecycle.json"), "utf8");

/** What Paseo does when a client subscribes: it calls the handler with a push function and an abort signal. */
function subscribe(handlers: Map<string, HookFn>, api: Api, agentId: string) {
  const push = vi.fn(async (_event: PlanView) => {});
  const controller = new AbortController();
  handlers.get(VIEW)!({ agentId }, { push, signal: controller.signal, paseo: api });
  return { push, controller, last: () => push.mock.calls.at(-1)?.[0] as PlanView | undefined };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "plan-subscription-"));
  const home = join(root, "home"), project = join(root, "project");
  await mkdir(project, { recursive: true });
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const harness = createHarness(project);
  const cleanup = createPlanChecklistServer(harness.server);
  const agentId = "agent-a";
  // Starting the service creates the inbox the skill writes to and restores saved plans.
  await harness.handlers.get(CONTROL)!({ agentId, action: "get" }, { paseo: harness.api });
  const planPath = join(project, "task_plan.md"), planId = randomUUID(), createdAt = Date.now();
  const identity = { version: 1, agentId, planId, path: planPath, createdAt };
  await writeFile(planPath, "# 计划\n- [ ] 第一步\n");
  await atomicJson(`${planPath}.paseo-plan.json`, identity);
  const requestId = randomUUID();
  await atomicJson(join(home, "plugin-settings", "plan-checklist", "inbox", `${requestId}.json`), { ...identity, event: "start", requestId });
  return {
    ...harness, agentId, planPath, cleanup,
    async dispose() {
      await cleanup();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("plan view subscription", () => {
  it("sends the current view when a session subscribes and again after its plan file changes", async () => {
    const f = await fixture();
    try {
      const subscriber = subscribe(f.handlers, f.api, f.agentId);
      // The inbox watcher delivers the skill's start notification, which reaches the subscriber.
      await expect.poll(() => subscriber.last()?.visible, { timeout: 4000 }).toBe(true);
      const started = subscriber.last()!;
      expect(started.plan).toEqual({ id: expect.any(String), state: "active" });
      expect(started.card?.tasks.map(t => t.status)).toEqual(["pending"]);
      const planId = started.plan!.id;

      await writeFile(f.planPath, "# 计划\n- [x] 第一步\n");
      await expect.poll(() => subscriber.last()?.card?.tasks[0]?.status, { timeout: 4000 }).toBe("completed");
      expect(subscriber.last()?.plan?.id).toBe(planId);
      expect(await readFile(f.planPath, "utf8")).toContain("[x]");

      // A session that never registered a plan is told so and hears nothing else.
      const other = subscribe(f.handlers, f.api, "agent-none");
      await expect.poll(() => other.last()).toEqual({ card: null, plan: null, visible: false });
      await writeFile(f.planPath, "# 计划\n- [x] 第一步\n- [ ] 第二步\n");
      await expect.poll(() => subscriber.last()?.card?.tasks.length, { timeout: 4000 }).toBe(2);
      expect(other.push).toHaveBeenCalledTimes(1);
    } finally { await f.dispose(); }
  }, 15000);

  it("stops sending to a subscriber that released", async () => {
    const f = await fixture();
    try {
      const subscriber = subscribe(f.handlers, f.api, f.agentId);
      await expect.poll(() => subscriber.last()?.visible, { timeout: 4000 }).toBe(true);
      subscriber.controller.abort();
      await writeFile(f.planPath, "# 计划\n- [x] 第一步\n");
      await expect.poll(async () => JSON.parse(await readFile(join(process.env.PASEO_HOME!, "plugin-settings", "plan-checklist", "lifecycle.json"), "utf8")).agents[f.agentId].plans[subscriber.last()!.plan!.id].card.tasks[0].status, { timeout: 4000 }).toBe("completed");
      const count = subscriber.push.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(subscriber.push).toHaveBeenCalledTimes(count);
    } finally { await f.dispose(); }
  }, 15000);

  it("tells subscribers an archived session shows no plan, then serves them nothing", async () => {
    const f = await fixture();
    try {
      const subscriber = subscribe(f.handlers, f.api, f.agentId);
      await expect.poll(() => subscriber.last()?.visible, { timeout: 4000 }).toBe(true);
      await f.hooks.get("agent.archive.after")!({ agent: { id: f.agentId }, archivedAt: new Date().toISOString() }, { paseo: f.api });
      await expect.poll(() => subscriber.last()).toEqual({ card: null, plan: null, visible: false });
      const count = subscriber.push.mock.calls.length;
      await writeFile(f.planPath, "# 计划\n- [x] 第一步\n");
      await new Promise(resolve => setTimeout(resolve, 1000));
      expect(subscriber.push).toHaveBeenCalledTimes(count);
      expect(vi.mocked(fs.unwatchFile)).toHaveBeenCalledWith(f.planPath, expect.any(Function));
    } finally { await f.dispose(); }
  }, 15000);

  it("releases the plan file watch and sends nothing more once the plugin stops", async () => {
    const f = await fixture();
    try {
      const subscriber = subscribe(f.handlers, f.api, f.agentId);
      await expect.poll(() => subscriber.last()?.visible, { timeout: 4000 }).toBe(true);
      vi.mocked(fs.unwatchFile).mockClear();
      await f.cleanup();
      expect(vi.mocked(fs.unwatchFile)).toHaveBeenCalledWith(f.planPath, expect.any(Function));
      const count = subscriber.push.mock.calls.length;
      await writeFile(f.planPath, "# 计划\n- [x] 第一步\n");
      await new Promise(resolve => setTimeout(resolve, 1000));
      expect(subscriber.push).toHaveBeenCalledTimes(count);
      // A late subscription is refused without touching the ledger.
      const late = subscribe(f.handlers, f.api, f.agentId);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(late.push).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  }, 15000);

  it("starts over after a failed first start once the ledger is readable again, sharing one start between concurrent callers", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-restart-"));
    const previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = join(root, "home");
    const project = join(root, "project"); await mkdir(project);
    const settings = join(process.env.PASEO_HOME, "plugin-settings", "plan-checklist"), ledger = join(settings, "lifecycle.json");
    const planPath = join(project, "a.md");
    const restore = vi.spyOn(NotificationService.prototype, "restore");
    let harness: ReturnType<typeof createHarness> | undefined, cleanup: Awaited<ReturnType<typeof createPlanChecklistServer>> | undefined;
    try {
      await mkdir(settings, { recursive: true });
      await writeFile(ledger, "{ not json");
      const damaged = await readFile(ledger, "utf8");
      harness = createHarness(project);
      cleanup = createPlanChecklistServer(harness.server);
      // A damaged ledger is refused and left exactly as it was, and the refusal does not stick.
      await expect(CONTROL_CALL(harness, "agent-a")).rejects.toThrow(/无法读取/);
      expect(await readFile(ledger, "utf8")).toBe(damaged);
      expect(restore).toHaveBeenCalledTimes(1);
      await writeFile(ledger, JSON.stringify({ version: 1, agents: {} }));
      expect(await CONTROL_CALL(harness, "agent-a")).toEqual({ card: null, plan: null, visible: false });
      expect(restore).toHaveBeenCalledTimes(2);

      // Calls that arrive together share one start and one file watch.
      await writeFile(planPath, "# a\n- [ ] step");
      await atomicJson(ledger, { version: 1, agents: { "agent-a": { workspaceId: "ws-1", activePlanId: "p", plans: {
        p: { path: planPath, createdAt: 1, status: "active", card: { title: "a", tasks: [], source: { kind: "file", path: planPath } } },
      } } } });
      await cleanup(); cleanup = undefined;
      vi.mocked(fs.watchFile).mockClear();
      const late = createHarness(project);
      cleanup = createPlanChecklistServer(late.server);
      await Promise.all([CONTROL_CALL(late, "agent-a"), CONTROL_CALL(late, "agent-b"), NEXT_TURN(late, "agent-a")]);
      expect(restore).toHaveBeenCalledTimes(3);
      expect(watchCount(planPath)).toBe(1);
    } finally {
      restore.mockRestore();
      await cleanup?.();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it("watches a closed session's plan again on its next turn or when its panel reopens, without duplicating the watch", async () => {
    const f = await fixture();
    try {
      const subscriber = subscribe(f.handlers, f.api, f.agentId);
      await expect.poll(() => subscriber.last()?.visible, { timeout: 4000 }).toBe(true);
      await CLOSED(f, f.agentId);
      expect(vi.mocked(fs.unwatchFile)).toHaveBeenCalledWith(f.planPath, expect.any(Function));

      // The session is reopened and works again: edits reach the panel while the turn is still running.
      vi.mocked(fs.watchFile).mockClear();
      await NEXT_TURN(f, f.agentId); await NEXT_TURN(f, f.agentId); await NEXT_TURN(f, f.agentId);
      expect(watchCount(f.planPath)).toBe(1);
      await writeFile(f.planPath, "# 计划\n- [x] 第一步\n");
      await expect.poll(() => subscriber.last()?.card?.tasks[0]?.status, { timeout: 4000 }).toBe("completed");

      // A panel opened after another close is served the same way, however many clients open it.
      await CLOSED(f, f.agentId);
      const reopened = subscribe(f.handlers, f.api, f.agentId);
      await expect.poll(() => reopened.last()?.card?.tasks[0]?.status, { timeout: 4000 }).toBe("completed");
      vi.mocked(fs.watchFile).mockClear();
      subscribe(f.handlers, f.api, f.agentId); subscribe(f.handlers, f.api, f.agentId);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(watchCount(f.planPath)).toBe(0);
      await writeFile(f.planPath, "# 计划\n- [x] 第一步\n- [ ] 第二步\n");
      await expect.poll(() => reopened.last()?.card?.tasks.length, { timeout: 4000 }).toBe(2);
    } finally { await f.dispose(); }
  }, 15000);

  it("stops serving sessions the daemon no longer holds, without rewriting their record on every start", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-dormant-"));
    const previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = join(root, "home");
    const project = join(root, "project"); await mkdir(project);
    const settings = join(process.env.PASEO_HOME, "plugin-settings", "plan-checklist");
    const stale = "同步失败：Error: 无法通知不存在或已归档的会话";
    const plans: Record<string, string> = {}, planIds: Record<string, string> = {}, agents: Record<string, unknown> = {};
    for (const id of ["agent-live", "agent-gone", "agent-archived", "agent-flaky"]) {
      plans[id] = join(project, `${id}.md`); planIds[id] = randomUUID();
      await writeFile(plans[id]!, `# ${id}\n- [ ] step`);
      await writeFile(`${plans[id]}.paseo-plan.json`, JSON.stringify({ version: 1, agentId: id, planId: planIds[id], path: plans[id], createdAt: 1 }));
      agents[id] = { workspaceId: "ws-1", activePlanId: planIds[id], plans: { [planIds[id]!]: { path: plans[id], createdAt: 1, status: "active", card: { title: id, tasks: [], source: { kind: "file", path: plans[id] }, warning: stale } } } };
    }
    await mkdir(settings, { recursive: true });
    await writeFile(join(settings, "lifecycle.json"), JSON.stringify({ version: 1, agents }));
    // The daemon holds `live`, answers nothing for `gone`, holds `archived` as archived, and cannot be asked about `flaky`.
    const held = (id: string, archivedAt: string | null = null) => async () => ({ agent: { id, cwd: project, workspaceId: "ws-1", archivedAt } });
    const answers: Record<string, () => Promise<unknown>> = {
      "agent-live": held("agent-live"), "agent-gone": async () => null,
      "agent-archived": held("agent-archived", "2026-12-01T00:00:00.000Z"), "agent-flaky": async () => { throw new Error("daemon reconnecting"); },
    };
    const f = createHarness(project, id => answers[id]!());
    const cleanup = createPlanChecklistServer(f.server);
    try {
      await CONTROL_CALL(f, "agent-none");
      expect(watchCount(plans["agent-gone"]!)).toBe(0);
      expect(watchCount(plans["agent-archived"]!)).toBe(0);
      expect(watchCount(plans["agent-live"]!)).toBe(1);
      // A failed lookup proves nothing, so that session keeps its watch and only shows a sync warning.
      expect(watchCount(plans["agent-flaky"]!)).toBe(1);
      expect(await CONTROL_CALL(f, "agent-gone")).toMatchObject({ card: null, visible: false });
      const ledger = JSON.parse(await ledgerText());
      for (const id of ["agent-gone", "agent-archived"]) {
        expect(ledger.agents[id].retiredAt).toBeTruthy();
        expect(ledger.agents[id].plans[planIds[id]].card.warning).toBeUndefined();
      }
      expect(ledger.agents["agent-live"].retiredAt).toBeUndefined();
      expect(ledger.agents["agent-live"].plans[planIds["agent-live"]].card.warning).toBeUndefined();
      expect(ledger.agents["agent-flaky"].plans[planIds["agent-flaky"]].card.warning).toContain("同步失败");

      // Nothing more is written for them, and no new start or turn watches them again.
      const settled = await ledgerText();
      await CONTROL_CALL(f, "agent-live", "refresh");
      await NEXT_TURN(f, "agent-gone"); await NEXT_TURN(f, "agent-archived");
      expect(await ledgerText()).toBe(settled);
      expect(watchCount(plans["agent-gone"]!)).toBe(0);

      // A failed lookup proves nothing: a retired session stays retired instead of waking up.
      answers["agent-gone"] = async () => { throw new Error("daemon reconnecting"); };
      await NEXT_TURN(f, "agent-gone");
      expect(JSON.parse(await ledgerText()).agents["agent-gone"].retiredAt).toBeTruthy();
      expect(watchCount(plans["agent-gone"]!)).toBe(0);
      expect(await CONTROL_CALL(f, "agent-gone")).toMatchObject({ card: null, visible: false });

      // A session the daemon holds again shows its plan once more.
      answers["agent-gone"] = held("agent-gone");
      await NEXT_TURN(f, "agent-gone");
      expect((await CONTROL_CALL(f, "agent-gone")).visible).toBe(true);
      expect(watchCount(plans["agent-gone"]!)).toBe(1);
      expect(JSON.parse(await ledgerText()).agents["agent-gone"].retiredAt).toBeUndefined();
    } finally {
      await cleanup();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it("skips the daemon query for sessions without a ledger record and serves them a hidden view", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-no-record-"));
    const previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = join(root, "home");
    const project = join(root, "project"); await mkdir(project);
    const settings = join(process.env.PASEO_HOME, "plugin-settings", "plan-checklist");
    await mkdir(settings, { recursive: true });
    const planPath = join(project, "recorded.md"), planId = randomUUID();
    await writeFile(planPath, "# recorded\n- [ ] step");
    await writeFile(`${planPath}.paseo-plan.json`, JSON.stringify({ version: 1, agentId: "agent-recorded", planId, path: planPath, createdAt: 1 }));
    await writeFile(join(settings, "lifecycle.json"), JSON.stringify({ version: 1, agents: {
      "agent-recorded": { workspaceId: "ws-1", activePlanId: planId, plans: { [planId]: { path: planPath, createdAt: 1, status: "active", card: { title: "recorded", tasks: [], source: { kind: "file", path: planPath } } } } },
    } }));
    const asked: string[] = [];
    const f = createHarness(project, async id => {
      asked.push(id);
      return { agent: { id, cwd: project, workspaceId: "ws-1", archivedAt: id === "agent-archived" ? "2026-12-01T00:00:00.000Z" : null } };
    });
    const cleanup = createPlanChecklistServer(f.server);
    try {
      // A turn of a session the ledger never recorded must not queue a daemon lookup.
      await NEXT_TURN(f, "agent-none");
      expect(asked).not.toContain("agent-none");
      // A recorded session still gets its liveness check and exactly one watch.
      await NEXT_TURN(f, "agent-recorded");
      expect(asked).toContain("agent-recorded");
      expect(watchCount(planPath)).toBe(1);
      // Subscribing without a record yields the hidden view. An archived session without a record is
      // no longer refused through a daemon query; it simply sees nothing until its subscriber aborts.
      const none = subscribe(f.handlers, f.api, "agent-none");
      await expect.poll(() => none.last()).toEqual({ card: null, plan: null, visible: false });
      const archived = subscribe(f.handlers, f.api, "agent-archived");
      await expect.poll(() => archived.last()).toEqual({ card: null, plan: null, visible: false });
      expect(asked).not.toContain("agent-archived");
    } finally {
      await cleanup();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);
});
