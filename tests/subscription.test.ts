import * as fs from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { createPlanChecklistServer } from "../index.server";
import { atomicJson, type Api } from "../server/notifications";
import type { PlanView } from "../shared/contracts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, watchFile: actual.watchFile, unwatchFile: vi.fn(actual.unwatchFile) };
});

type HookFn = (...args: any[]) => any;
const VIEW = "plan-checklist.view", CONTROL = "plan-checklist.control";

function createHarness(project: string, home: string) {
  const hooks = new Map<string, HookFn>(), handlers = new Map<string, HookFn>();
  const server = {
    addHook(name: string, fn: HookFn) { hooks.set(name, fn); return () => hooks.delete(name); },
    handle(contract: { name: string }, fn: HookFn) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext;
  const api = { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { id, cwd: project, workspaceId: "ws-1", archivedAt: null } }) }) } } as unknown as Api;
  return { hooks, handlers, server, api };
}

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
  const harness = createHarness(project, home);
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
      await f.hooks.get("agent.archive.after")!({ agent: { id: f.agentId }, archivedAt: new Date().toISOString() });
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
});
