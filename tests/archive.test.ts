import * as fs from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { createPlanChecklistServer } from "../index.server";
import type { Api } from "../server/notifications";
import type { PlanView } from "../shared/contracts";

// Count real file watches the same way the subscription tests do, while keeping the real behaviour.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, watchFile: vi.fn(actual.watchFile), unwatchFile: vi.fn(actual.unwatchFile) };
});

type HookFn = (...args: any[]) => any;
const CONTROL = "plan-checklist.control";
const ledgerOf = (home: string) => join(home, "plugin-settings", "plan-checklist", "lifecycle.json");
const watchCount = (path: string) => vi.mocked(fs.watchFile).mock.calls.filter(([watched]) => watched === path).length;
const ledgerAgents = async (home: string) => JSON.parse(await readFile(ledgerOf(home), "utf8")).agents as Record<string, any>;

/** The daemon answers every session as held and unarchived unless a test overrides it. */
function createHarness(project: string, lookup?: (id: string) => Promise<unknown>) {
  const hooks = new Map<string, HookFn>(), rpcs = new Map<string, HookFn>();
  const server = {
    addHook(name: string, fn: HookFn) { hooks.set(name, fn); return () => hooks.delete(name); },
    handle(contract: { name: string }, fn: HookFn) { rpcs.set(contract.name, fn); },
  } as unknown as PluginServerContext;
  const makeApi = (agentId: string): Api => ({
    agents: {
      ref: (id: string) => ({
        refresh: async () => lookup
          ? lookup(id || agentId)
          : { agent: { id: id || agentId, cwd: project, workspaceId: "ws-1", archivedAt: null } },
      }),
    },
  }) as unknown as Api;
  return { hooks, rpcs, server, makeApi };
}

async function openTools(hooks: Map<string, HookFn>) {
  const opened = (await hooks.get("agent.open.before")!({
    request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [] },
  })) as { tools: Array<{ name: string; execute: HookFn }> };
  return opened.tools;
}

const ctxFor = (id: string, project: string, api: Api) =>
  ({ agent: { id, cwd: project, workspaceId: "ws-1" }, paseo: api, signal: new AbortController().signal });

/** The host always passes a hook context carrying `paseo`; the archive hook now relies on it. */
const ARCHIVE = (f: { hooks: Map<string, HookFn>; makeApi: (id: string) => Api }, id: string) =>
  f.hooks.get("agent.archive.after")!({ agent: { id }, archivedAt: new Date().toISOString() }, { paseo: f.makeApi(id) }) as Promise<void>;
const NEXT_TURN = (f: { hooks: Map<string, HookFn>; makeApi: (id: string) => Api }, id: string) =>
  f.hooks.get("agent.turn.before")!({ agent: { id } }, { paseo: f.makeApi(id) }) as Promise<void>;
const CLOSE = (f: { hooks: Map<string, HookFn> }, id: string) =>
  f.hooks.get("agent.close.after")!({ agent: { id } }) as Promise<void>;
const GET = (f: { rpcs: Map<string, HookFn>; makeApi: (id: string) => Api }, id: string) =>
  f.rpcs.get(CONTROL)!({ agentId: id, action: "get" }, { paseo: f.makeApi(id) }) as Promise<PlanView>;

async function setup(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project"), home = join(root, "home");
  await mkdir(project, { recursive: true });
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const harness = createHarness(project);
  const cleanup = createPlanChecklistServer(harness.server);
  return {
    root, project, home, ...harness, cleanup,
    async dispose() {
      await cleanup();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("archiving a session retires its plan ownership", () => {
  it("retires an archived session so another session can reset-take its plan file", async () => {
    const f = await setup("plan-archive-retire-");
    try {
      const [startTool] = await openTools(f.hooks);
      const planFile = join(f.project, "task_plan.md");
      await writeFile(planFile, "# Plan\n- [ ] step\n");
      const started = (await startTool!.execute({ path: "task_plan.md" }, ctxFor("agent-a", f.project, f.makeApi("agent-a")))) as { structuredContent: { ok: boolean; planId: string } };
      expect(started.structuredContent.ok).toBe(true);
      const oldPlanId = started.structuredContent.planId;

      // Archive A without ever triggering its turn.before: the hook alone must mark it retired.
      await ARCHIVE(f, "agent-a");
      const agents = await ledgerAgents(f.home);
      expect(agents["agent-a"].retiredAt).toBeTruthy();
      expect(agents["agent-a"].plans[oldPlanId]).toBeTruthy();

      // B can now take over the same file with reset, and A keeps its history but shows nothing.
      const taken = (await startTool!.execute({ path: "task_plan.md", reset: true }, ctxFor("agent-b", f.project, f.makeApi("agent-b")))) as { isError?: boolean; structuredContent: { ok: boolean; planId: string; view: { visible: boolean } } };
      expect(taken.isError).toBeUndefined();
      expect(taken.structuredContent.ok).toBe(true);
      expect(taken.structuredContent.view.visible).toBe(true);
      expect(JSON.parse(await readFile(`${planFile}.paseo-plan.json`, "utf8"))).toMatchObject({ agentId: "agent-b", planId: taken.structuredContent.planId });
      expect((await GET(f, "agent-a")).visible).toBe(false);
    } finally { await f.dispose(); }
  });

  it("retires an archived session even before the service is lazily initialized (cold start)", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-archive-cold-"));
    const project = join(root, "project"), home = join(root, "home");
    await mkdir(project, { recursive: true });
    const previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const planFile = join(project, "task_plan.md");
    await writeFile(planFile, "# Plan\n- [ ] step\n");
    let cleanup1: Awaited<ReturnType<typeof createPlanChecklistServer>> | undefined;
    let cleanup2: Awaited<ReturnType<typeof createPlanChecklistServer>> | undefined;
    try {
      // Instance 1 registers A's plan, persisting the ledger, then the plugin stops.
      const h1 = createHarness(project);
      cleanup1 = createPlanChecklistServer(h1.server);
      const [start1] = await openTools(h1.hooks);
      const started = (await start1!.execute({ path: "task_plan.md" }, ctxFor("agent-a", project, h1.makeApi("agent-a")))) as { structuredContent: { ok: boolean; planId: string } };
      expect(started.structuredContent.ok).toBe(true);
      const oldPlanId = started.structuredContent.planId;
      await cleanup1(); cleanup1 = undefined;

      // Instance 2 cold start: no tool, RPC or turn has initialized the service yet.
      const h2 = createHarness(project);
      cleanup2 = createPlanChecklistServer(h2.server);
      await ARCHIVE(h2, "agent-a");
      const agents = await ledgerAgents(home);
      expect(agents["agent-a"].retiredAt).toBeTruthy();
      expect(agents["agent-a"].plans[oldPlanId]).toBeTruthy();

      const [start2] = await openTools(h2.hooks);
      const taken = (await start2!.execute({ path: "task_plan.md", reset: true }, ctxFor("agent-b", project, h2.makeApi("agent-b")))) as { isError?: boolean; structuredContent: { ok: boolean; view: { visible: boolean } } };
      expect(taken.isError).toBeUndefined();
      expect(taken.structuredContent.ok).toBe(true);
      expect(taken.structuredContent.view.visible).toBe(true);
    } finally {
      await cleanup1?.(); await cleanup2?.();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clears the retired mark and rebuilds exactly one watch when an archived session resumes", async () => {
    const f = await setup("plan-archive-resume-");
    try {
      const [startTool] = await openTools(f.hooks);
      const planFile = join(f.project, "task_plan.md");
      await writeFile(planFile, "# Plan\n- [ ] step\n");
      const started = (await startTool!.execute({ path: "task_plan.md" }, ctxFor("agent-a", f.project, f.makeApi("agent-a")))) as { structuredContent: { ok: boolean } };
      expect(started.structuredContent.ok).toBe(true);

      await ARCHIVE(f, "agent-a");
      expect((await ledgerAgents(f.home))["agent-a"].retiredAt).toBeTruthy();

      // The daemon holds A unarchived again; its next turn resumes it with exactly one watch.
      vi.mocked(fs.watchFile).mockClear();
      await NEXT_TURN(f, "agent-a");
      expect((await ledgerAgents(f.home))["agent-a"].retiredAt).toBeUndefined();
      expect(watchCount(planFile)).toBe(1);
      expect((await GET(f, "agent-a")).visible).toBe(true);
    } finally { await f.dispose(); }
  });

  it("close stops the watch without retiring, and a later turn restores the watch", async () => {
    const f = await setup("plan-close-guard-");
    try {
      const [startTool] = await openTools(f.hooks);
      const planFile = join(f.project, "task_plan.md");
      await writeFile(planFile, "# Plan\n- [ ] step\n");
      const started = (await startTool!.execute({ path: "task_plan.md" }, ctxFor("agent-a", f.project, f.makeApi("agent-a")))) as { structuredContent: { ok: boolean } };
      expect(started.structuredContent.ok).toBe(true);

      await CLOSE(f, "agent-a");
      // Close only stops the watch; it must not write retiredAt, so the session can resume its turn.
      expect((await ledgerAgents(f.home))["agent-a"].retiredAt).toBeUndefined();
      expect(vi.mocked(fs.unwatchFile)).toHaveBeenCalledWith(planFile, expect.any(Function));

      vi.mocked(fs.watchFile).mockClear();
      await NEXT_TURN(f, "agent-a");
      expect(watchCount(planFile)).toBe(1);
      expect((await ledgerAgents(f.home))["agent-a"].retiredAt).toBeUndefined();
    } finally { await f.dispose(); }
  });

  it("logs a non-fatal warning and does not throw when archive handling fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-archive-fail-"));
    const project = join(root, "project"), home = join(root, "home");
    await mkdir(project, { recursive: true });
    const settings = join(home, "plugin-settings", "plan-checklist");
    await mkdir(settings, { recursive: true });
    await writeFile(join(settings, "lifecycle.json"), "{ damaged");
    const previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const h = createHarness(project);
    const cleanup = createPlanChecklistServer(h.server);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // A damaged ledger makes ensure() fail; the archive hook must swallow it as a non-fatal warning.
      await expect(ARCHIVE(h, "agent-a")).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]![0])).toContain("[plan-checklist]");
      // The damaged ledger is left exactly as it was.
      expect(await readFile(join(settings, "lifecycle.json"), "utf8")).toBe("{ damaged");
    } finally {
      warn.mockRestore();
      await cleanup();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  });
});