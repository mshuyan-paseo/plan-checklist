import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import { createPlanChecklistServer } from "../index.server";
import { shouldInjectPlanTools } from "../server/agent-tools";
import type { Api } from "../server/runtime";

type HookFn = (...args: any[]) => any;

function createServerHarness(projectDir: string) {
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
          refresh: async () => ({
            agent: { id: id || agentId, cwd: projectDir, workspaceId: "ws-1", archivedAt: null },
          }),
        }),
      },
    }) as unknown as Api;

  return { hooks, rpcs, server, makeApi };
}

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

      // Cross-agent attempt on the same file must be rejected
      const ctxB = {
        agent: { id: "agent-b", cwd: project, workspaceId: "ws-1" },
        paseo: makeApi("agent-b"),
        signal: new AbortController().signal,
      };
      const hijacked = (await startTool!.execute({ path: "docs/task_plan.md", reset: true }, ctxB)) as {
        isError?: boolean;
        structuredContent: { ok: boolean };
      };
      expect(hijacked.isError).toBe(true);
      expect(hijacked.structuredContent.ok).toBe(false);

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
});
