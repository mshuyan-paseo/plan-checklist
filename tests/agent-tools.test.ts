import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import { createPlanChecklistServer } from "../index.server";
import { shouldInjectPlanTools } from "../server/agent-tools";
import type { Api } from "../server/notifications";

type HookFn = (...args: any[]) => any;

function createServerHarness(projectDir: string, lookup?: (id: string) => Promise<unknown>) {
  const hooks = new Map<string, HookFn>();
  const rpcs = new Map<string, HookFn>();
  const server = {
    addHook(name: string, fn: HookFn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
    handle(contract: { name: string }, fn: HookFn) {
      rpcs.set(contract.name, fn);
    },
  } as unknown as PluginServerContext;

  const makeApi = (agentId: string): Api =>
    ({
      agents: {
        ref: (id: string) => ({
          refresh: async () => lookup
            ? lookup(id || agentId)
            : { agent: { id: id || agentId, cwd: projectDir, workspaceId: "ws-1", archivedAt: null } },
        }),
      },
    }) as unknown as Api;

  return { hooks, rpcs, server, makeApi };
}

const CONTROL = "plan-checklist.control";
const ledgerOf = (home: string) => join(home, "plugin-settings", "plan-checklist", "lifecycle.json");

describe("plan-checklist built-in agent tools", () => {
  it("filters tool injection to root interactive non-background sessions only", () => {
    expect(shouldInjectPlanTools({ background: false, purpose: "interactive", labels: {} })).toBe(true);
    expect(shouldInjectPlanTools({ background: true, purpose: "interactive", labels: {} })).toBe(false);
    expect(shouldInjectPlanTools({ background: false, purpose: "history", labels: {} })).toBe(false);
    expect(
      shouldInjectPlanTools({
        background: false,
        purpose: "interactive",
        labels: { "paseo.parent-agent-id": "parent-1" },
      }),
    ).toBe(false);
  });

  it("registers tools via addHook and supports start, reset, completion, and cross-agent guards without external skills", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-tools-"));
    const home = join(root, "home");
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;

    const { hooks, server, makeApi } = createServerHarness(project);
    const cleanup = createPlanChecklistServer(server);

    try {
      expect(hooks.has("agent.open.before")).toBe(true);
      expect(hooks.has("agent.turn.before")).toBe(true);
      expect(hooks.has("agent.turn.after")).toBe(true);
      expect(hooks.has("agent.archive.after")).toBe(true);
      expect(hooks.has("agent.close.after")).toBe(true);

      // Subagent must be skipped
      const skipped = await hooks.get("agent.open.before")!({
        request: {
          background: false,
          purpose: "interactive",
          labels: { "paseo.parent-agent-id": "parent-1" },
          tools: [],
        },
      });
      expect(skipped).toBeUndefined();

      // Main session gets plan_checklist_start and plan_checklist_complete
      const opened = (await hooks.get("agent.open.before")!({
        request: {
          background: false,
          purpose: "interactive",
          labels: {},
          appendSystemPrompt: [],
          tools: [],
        },
      })) as {
        appendSystemPrompt: string[];
        tools: Array<{ name: string; execute: HookFn }>;
      };
      expect(opened.tools.map((t) => t.name)).toEqual(["plan_checklist_start", "plan_checklist_complete"]);
      expect(opened.appendSystemPrompt.at(-1)).toContain("plan_checklist_start");

      const [startTool, completeTool] = opened.tools;
      const planFile = join(project, "docs", "task_plan.md");
      await mkdir(join(project, "docs"), { recursive: true });
      await writeFile(planFile, "# Test Plan\n- [ ] Step 1\n- [ ] Step 2\n", "utf8");

      const ctxA = {
        agent: { id: "agent-a", cwd: project, workspaceId: "ws-1" },
        paseo: makeApi("agent-a"),
        signal: new AbortController().signal,
      };

      // Start via relative path
      const started = (await startTool!.execute({ path: "docs/task_plan.md" }, ctxA)) as {
        structuredContent: { ok: boolean; planId: string; view: { visible: boolean; plan: { state: string } } };
      };
      expect(started.structuredContent.ok).toBe(true);
      expect(started.structuredContent.view.visible).toBe(true);
      expect(started.structuredContent.view.plan.state).toBe("active");

      // Completing before steps are checked off returns isError: true
      const prematureComplete = (await completeTool!.execute({ path: planFile }, ctxA)) as {
        isError?: boolean;
        structuredContent: { ok: boolean };
      };
      expect(prematureComplete.isError).toBe(true);
      expect(prematureComplete.structuredContent.ok).toBe(false);

      // Another session cannot reuse this file's identity. A reset may hand the file over only when the
      // first session no longer shows it; while it is still shown, the refusal names the owner and the way out.
      const ctxB = {
        agent: { id: "agent-b", cwd: project, workspaceId: "ws-1" },
        paseo: makeApi("agent-b"),
        signal: new AbortController().signal,
      };
      const reused = (await startTool!.execute({ path: "docs/task_plan.md" }, ctxB)) as {
        isError?: boolean;
        structuredContent: { ok: boolean; error?: string };
      };
      expect(reused.isError).toBe(true);
      expect(reused.structuredContent.ok).toBe(false);
      expect(reused.structuredContent.error).toMatch(/无法直接复用.*reset/);
      const hijacked = (await startTool!.execute({ path: "docs/task_plan.md", reset: true }, ctxB)) as {
        isError?: boolean;
        structuredContent: { ok: boolean; error?: string };
      };
      expect(hijacked.isError).toBe(true);
      expect(hijacked.structuredContent.ok).toBe(false);
      expect(hijacked.structuredContent.error).toMatch(/正由会话 agent-a 展示/);
      expect(hijacked.structuredContent.error).toMatch(/结束这份计划/);
      expect(hijacked.structuredContent.error).toMatch(/reset: true/);

      // Check off steps and complete cleanly
      await writeFile(planFile, "# Test Plan\n- [x] Step 1\n- [x] Step 2\n", "utf8");
      const completed = (await completeTool!.execute({ path: "docs/task_plan.md" }, ctxA)) as {
        isError?: boolean;
        structuredContent: { ok: boolean; view: { plan: { state: string } } };
      };
      expect(completed.isError).toBeUndefined();
      expect(completed.structuredContent.ok).toBe(true);
      expect(completed.structuredContent.view.plan.state).toBe("completed");
    } finally {
      await cleanup();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("puts the previous identity back when a reset fails to register", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-reset-"));
    const project = join(root, "project");
    const home = join(root, "home");
    await mkdir(project, { recursive: true });
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;

    const { hooks, server, makeApi } = createServerHarness(project);
    const cleanup = createPlanChecklistServer(server);

    try {
      const opened = (await hooks.get("agent.open.before")!({
        request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [] },
      })) as { tools: Array<{ name: string; execute: HookFn }> };
      const [startTool, completeTool] = opened.tools;
      expect(opened.tools.map((t) => t.name)).toEqual(["plan_checklist_start", "plan_checklist_complete"]);
      const planFile = join(project, "task_plan.md");
      const sidecar = `${planFile}.paseo-plan.json`;
      await writeFile(planFile, "# Plan\n- [x] done\n");
      const ctx = { agent: { id: "agent-a", cwd: project, workspaceId: "ws-1" }, paseo: makeApi("agent-a"), signal: new AbortController().signal };

      const first = (await startTool!.execute({ path: "task_plan.md" }, ctx)) as { structuredContent: { ok: boolean; planId: string } };
      expect(first.structuredContent.ok).toBe(true);
      const originalPlanId = first.structuredContent.planId;
      const originalSidecar = await readFile(sidecar, "utf8");

      // The tool writes the new identity before the ledger reads the plan. A plan the ledger cannot
      // read makes that registration fail after the identity file was already replaced.
      await writeFile(planFile, Buffer.from([0xff, 0xfe, 0xfd]));
      const reset = (await startTool!.execute({ path: "task_plan.md", reset: true }, ctx)) as { isError?: boolean; structuredContent: { ok: boolean } };
      expect(reset.isError).toBe(true);
      expect(reset.structuredContent.ok).toBe(false);
      expect(await readFile(sidecar, "utf8")).toBe(originalSidecar);

      // The plan shown before the reset is still the registered one and completes under its own identity.
      await writeFile(planFile, "# Plan\n- [x] done\n");
      const completed = (await completeTool!.execute({ path: "task_plan.md" }, ctx)) as { isError?: boolean; structuredContent: { ok: boolean; planId: string } };
      expect(completed.isError).toBeUndefined();
      expect(completed.structuredContent.ok).toBe(true);
      expect(completed.structuredContent.planId).toBe(originalPlanId);
    } finally {
      await cleanup();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves no identity file when a first registration fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-first-fail-"));
    const project = join(root, "project");
    const home = join(root, "home");
    await mkdir(project, { recursive: true });
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const { hooks, server, makeApi } = createServerHarness(project);
    const cleanup = createPlanChecklistServer(server);
    try {
      const opened = (await hooks.get("agent.open.before")!({
        request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [] },
      })) as { tools: Array<{ name: string; execute: HookFn }> };
      const planFile = join(project, "task_plan.md");
      await writeFile(planFile, Buffer.from([0xc3, 0x28]));
      const ctx = { agent: { id: "agent-a", cwd: project, workspaceId: "ws-1" }, paseo: makeApi("agent-a"), signal: new AbortController().signal };
      const failed = (await opened.tools[0]!.execute({ path: "task_plan.md" }, ctx)) as { isError?: boolean };
      expect(failed.isError).toBe(true);
      await expect(readFile(`${planFile}.paseo-plan.json`, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await cleanup();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("hands a plan file synced from another machine over to the new session when reset is asked", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-takeover-"));
    const project = join(root, "project"), home = join(root, "home");
    await mkdir(join(project, "docs"), { recursive: true });
    const planFile = join(project, "docs", "task_plan.md"), sidecar = `${planFile}.paseo-plan.json`;
    await writeFile(planFile, "# Plan\n- [ ] step\n");
    // The first machine registered the plan where it lived under another path; the project was then synced here.
    const foreign = { version: 1, agentId: "agent-on-other-machine", planId: randomUUID(), path: join(root, "elsewhere", "docs", "task_plan.md"), createdAt: 1 };
    const written = JSON.stringify(foreign);
    await writeFile(sidecar, written);
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const { hooks, server, makeApi } = createServerHarness(project);
    const cleanup = createPlanChecklistServer(server);
    try {
      const opened = (await hooks.get("agent.open.before")!({
        request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [] },
      })) as { tools: Array<{ name: string; execute: HookFn }> };
      const [startTool] = opened.tools;
      const ctx = { agent: { id: "agent-new", cwd: project, workspaceId: "ws-1" }, paseo: makeApi("agent-new"), signal: new AbortController().signal };

      // Without a reset the other machine's identity is neither reused nor changed.
      const refused = (await startTool!.execute({ path: "docs/task_plan.md" }, ctx)) as { isError?: boolean; structuredContent: { ok: boolean; error?: string } };
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent.error).toMatch(/无法直接复用/);
      expect(await readFile(sidecar, "utf8")).toBe(written);

      const taken = (await startTool!.execute({ path: "docs/task_plan.md", reset: true }, ctx)) as { isError?: boolean; structuredContent: { ok: boolean; planId: string; view: { visible: boolean } } };
      expect(taken.isError).toBeUndefined();
      expect(taken.structuredContent.ok).toBe(true);
      expect(taken.structuredContent.view.visible).toBe(true);
      expect(JSON.parse(await readFile(sidecar, "utf8"))).toMatchObject({ version: 1, agentId: "agent-new", planId: taken.structuredContent.planId, path: planFile, createdAt: expect.any(Number) });
      expect(taken.structuredContent.planId).not.toBe(foreign.planId);
    } finally {
      await cleanup();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lets reset take over a file whose old session has retired", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-retired-takeover-"));
    const project = join(root, "project"), home = join(root, "home");
    await mkdir(project, { recursive: true });
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const held = (id: string, archivedAt: string | null = null) => async () => ({ agent: { id, cwd: project, workspaceId: "ws-1", archivedAt } });
    const answers: Record<string, () => Promise<unknown>> = { "agent-old": held("agent-old"), "agent-new": held("agent-new") };
    const { hooks, rpcs, server, makeApi } = createServerHarness(project, id => answers[id]!());
    const cleanup = createPlanChecklistServer(server);
    try {
      const opened = (await hooks.get("agent.open.before")!({
        request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [] },
      })) as { tools: Array<{ name: string; execute: HookFn }> };
      const [startTool] = opened.tools;
      const planFile = join(project, "task_plan.md");
      await writeFile(planFile, "# Plan\n- [ ] step\n");
      const ctxOld = { agent: { id: "agent-old", cwd: project, workspaceId: "ws-1" }, paseo: makeApi("agent-old"), signal: new AbortController().signal };
      const started = (await startTool!.execute({ path: "task_plan.md" }, ctxOld)) as { structuredContent: { ok: boolean; planId: string } };
      expect(started.structuredContent.ok).toBe(true);
      const oldPlanId = started.structuredContent.planId;

      // The daemon no longer holds the old session unarchived; its next turn retires it.
      answers["agent-old"] = held("agent-old", "2026-12-10T00:00:00.000Z");
      await hooks.get("agent.turn.before")!({ agent: { id: "agent-old" } }, { paseo: makeApi("agent-old") });
      expect(JSON.parse(await readFile(ledgerOf(home), "utf8")).agents["agent-old"].retiredAt).toBeTruthy();

      const ctxNew = { agent: { id: "agent-new", cwd: project, workspaceId: "ws-1" }, paseo: makeApi("agent-new"), signal: new AbortController().signal };
      const taken = (await startTool!.execute({ path: "task_plan.md", reset: true }, ctxNew)) as { isError?: boolean; structuredContent: { ok: boolean; planId: string; view: { visible: boolean } } };
      expect(taken.isError).toBeUndefined();
      expect(taken.structuredContent.ok).toBe(true);
      expect(taken.structuredContent.view.visible).toBe(true);
      expect(JSON.parse(await readFile(`${planFile}.paseo-plan.json`, "utf8"))).toMatchObject({ agentId: "agent-new", planId: taken.structuredContent.planId });
      // The retired session keeps its history but shows nothing.
      const ledger = JSON.parse(await readFile(ledgerOf(home), "utf8"));
      expect(ledger.agents["agent-old"].plans[oldPlanId]).toBeTruthy();
      expect(ledger.agents["agent-old"].retiredAt).toBeTruthy();
      expect((await rpcs.get(CONTROL)!({ agentId: "agent-old", action: "get" }, { paseo: makeApi("agent-old") })).visible).toBe(false);
    } finally {
      await cleanup();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lets reset take over a file whose old plan was explicitly closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-closed-takeover-"));
    const project = join(root, "project"), home = join(root, "home");
    await mkdir(project, { recursive: true });
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const { hooks, rpcs, server, makeApi } = createServerHarness(project);
    const cleanup = createPlanChecklistServer(server);
    try {
      const opened = (await hooks.get("agent.open.before")!({
        request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [] },
      })) as { tools: Array<{ name: string; execute: HookFn }> };
      const [startTool, completeTool] = opened.tools;
      const planFile = join(project, "task_plan.md");
      await writeFile(planFile, "# Plan\n- [ ] step\n");
      const ctxOld = { agent: { id: "agent-old", cwd: project, workspaceId: "ws-1" }, paseo: makeApi("agent-old"), signal: new AbortController().signal };
      const started = (await startTool!.execute({ path: "task_plan.md" }, ctxOld)) as { structuredContent: { ok: boolean; planId: string } };
      expect(started.structuredContent.ok).toBe(true);
      const oldPlanId = started.structuredContent.planId;

      // The old session finishes and explicitly closes its plan; it stays live but shows nothing.
      await writeFile(planFile, "# Plan\n- [x] step\n");
      const completed = (await completeTool!.execute({ path: "task_plan.md" }, ctxOld)) as { structuredContent: { ok: boolean } };
      expect(completed.structuredContent.ok).toBe(true);
      const closed = await rpcs.get(CONTROL)!({ agentId: "agent-old", action: "close", planId: oldPlanId }, { paseo: makeApi("agent-old") });
      expect(closed.visible).toBe(false);

      const ctxNew = { agent: { id: "agent-new", cwd: project, workspaceId: "ws-1" }, paseo: makeApi("agent-new"), signal: new AbortController().signal };
      const taken = (await startTool!.execute({ path: "task_plan.md", reset: true }, ctxNew)) as { isError?: boolean; structuredContent: { ok: boolean; planId: string; view: { visible: boolean } } };
      expect(taken.isError).toBeUndefined();
      expect(taken.structuredContent.ok).toBe(true);
      expect(taken.structuredContent.view.visible).toBe(true);
      expect(JSON.parse(await readFile(`${planFile}.paseo-plan.json`, "utf8"))).toMatchObject({ agentId: "agent-new", planId: taken.structuredContent.planId });
      const ledger = JSON.parse(await readFile(ledgerOf(home), "utf8"));
      expect(ledger.agents["agent-old"].plans[oldPlanId].closedAt).toBeTruthy();
    } finally {
      await cleanup();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to start or complete a plan that a newer plan of the same session replaced", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-replaced-"));
    const project = join(root, "project"), home = join(root, "home");
    await mkdir(project, { recursive: true });
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    const { hooks, rpcs, server, makeApi } = createServerHarness(project);
    const cleanup = createPlanChecklistServer(server);
    try {
      const opened = (await hooks.get("agent.open.before")!({
        request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [] },
      })) as { tools: Array<{ name: string; execute: HookFn }> };
      const [startTool, completeTool] = opened.tools;
      const oldFile = join(project, "old.md"), newFile = join(project, "new.md");
      await writeFile(oldFile, "# Old\n- [x] done\n");
      await writeFile(newFile, "# New\n- [ ] step\n");
      const ctx = { agent: { id: "agent-a", cwd: project, workspaceId: "ws-1" }, paseo: makeApi("agent-a"), signal: new AbortController().signal };
      const first = (await startTool!.execute({ path: "old.md" }, ctx)) as { structuredContent: { ok: boolean; planId: string } };
      expect(first.structuredContent.ok).toBe(true);
      const second = (await startTool!.execute({ path: "new.md" }, ctx)) as { structuredContent: { ok: boolean; planId: string; view: { plan: { id: string } } } };
      expect(second.structuredContent.ok).toBe(true);
      const newPlanId = second.structuredContent.planId;

      // Starting the replaced plan again must not claim success while the panel shows the newer plan.
      const again = (await startTool!.execute({ path: "old.md" }, ctx)) as { isError?: boolean; structuredContent: { ok: boolean; error?: string } };
      expect(again.isError).toBe(true);
      expect(again.structuredContent.ok).toBe(false);
      expect(again.structuredContent.error).toMatch(/已被本会话的较新计划取代/);
      expect(again.structuredContent.error).toMatch(/reset: true/);
      const completed = (await completeTool!.execute({ path: "old.md" }, ctx)) as { isError?: boolean; structuredContent: { ok: boolean; error?: string } };
      expect(completed.isError).toBe(true);
      expect(completed.structuredContent.ok).toBe(false);
      expect(completed.structuredContent.error).toMatch(/已被本会话的较新计划取代/);

      // The hinted way out works: a reset re-shows the old file under a fresh plan id.
      const reset = (await startTool!.execute({ path: "old.md", reset: true }, ctx)) as { isError?: boolean; structuredContent: { ok: boolean; planId: string; view: { plan: { id: string } } } };
      expect(reset.isError).toBeUndefined();
      expect(reset.structuredContent.ok).toBe(true);
      expect(reset.structuredContent.view.plan.id).toBe(reset.structuredContent.planId);
      expect(reset.structuredContent.planId).not.toBe(newPlanId);
      const view = await rpcs.get(CONTROL)!({ agentId: "agent-a", action: "get" }, { paseo: makeApi("agent-a") });
      expect(view.visible).toBe(true);
    } finally {
      await cleanup();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(root, { recursive: true, force: true });
    }
  });
});
