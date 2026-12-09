import { describe, expect, it, vi } from "vitest";
vi.mock("@getpaseo/plugin/client/ui", () => ({ ComposerPill: () => null }));
vi.mock("../client/plan-panel", () => ({ PlanPanel: () => null }));
import contribute from "../index.client";
import { planPill } from "../client/plan-view";
import type { PlanView } from "../shared/contracts";

const view = (patch: Partial<PlanView>): PlanView => ({ card: null, plan: null, visible: false, ...patch });
const card = { title: "计划", tasks: [], source: { kind: "file" as const, path: "docs/plan.md" } };

describe("composer pill item", () => {
  it("registers one declarative pill item and the compatibility renderer, then cleans both up", async () => {
    const items: any[] = [], renderers: any[] = [], released: string[] = [];
    const client = {
      addComposerPillItem: (contribution: any) => { items.push(contribution); return () => { released.push("pill"); }; },
      addTimelineRenderer: (contribution: any) => { renderers.push(contribution); return () => { released.push("renderer"); }; },
    };
    const cleanup = contribute(client as any);
    expect(items).toHaveLength(1);
    // Paseo mounts the item's component for each visible session tab and passes it that session's agentId.
    expect(items[0]).toMatchObject({ id: "execution-plan", title: "执行计划" });
    expect(typeof items[0].Component).toBe("function");
    expect(items[0]).not.toHaveProperty("agentId");
    expect(items[0]).not.toHaveProperty("workspaceId");

    expect(renderers).toHaveLength(1);
    const renderer = renderers[0];
    expect(renderer.kind).toBe("execution-plan");
    // Items stored by older plugin versions, whatever they hold, render nothing instead of an "unavailable" notice.
    expect(renderer.schema.safeParse({ title: "旧计划", tasks: [], source: { kind: "native" } }).success).toBe(true);
    expect(renderer.schema.safeParse({ title: "旧计划", tasks: [], source: { kind: "file", path: "p.md" } }).success).toBe(true);
    expect(renderer.Component({ item: { type: "plugin", kind: "execution-plan", version: 1, data: { title: "旧计划" } } } as any)).toBeNull();

    await cleanup();
    expect(released).toEqual(["renderer", "pill"]);
  });

  it("shows a pill only for a visible plan, naming a completed plan", () => {
    expect(planPill(null)).toBeNull();
    expect(planPill(view({}))).toBeNull();
    expect(planPill(view({ plan: { id: "p", state: "closed" } }))).toBeNull();
    expect(planPill(view({ card, visible: true }))).toBeNull();
    expect(planPill(view({ card, plan: { id: "p", state: "active" }, visible: true }))).toEqual({ title: "执行计划", label: "计划" });
    expect(planPill(view({ card, plan: { id: "p", state: "completed" }, visible: true }))).toEqual({ title: "执行计划", label: "计划 · 已完成" });
  });
});
