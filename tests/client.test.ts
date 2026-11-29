import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../client/source-picker", () => ({ SourcePicker: () => null }));
import contribute from "../index.client";

afterEach(() => vi.useRealTimers());
describe("notified composer pills", () => {
  it("only registers notified plans and removes ended plans without affecting other sessions", async () => {
    vi.useFakeTimers();
    let plans: any[] = [];
    const added: any[] = [], removed: string[] = [];
    const release = vi.fn(async () => {});
    const client = {
      rpc: async () => ({ plans }), addTimelineRenderer: () => () => {},
      addComposerPill: (p: any) => { added.push(p); return { remove: () => removed.push(p.agentId), update: (patch: any) => Object.assign(p.button, patch) }; },
      paseo: { agents: { list: async () => ({
        entries: ["a", "b", "unnotified"].map(id => ({ agent: { id, workspaceId: "w", archivedAt: null } })),
        pageInfo: {}, subscription: { release, subscribe: () => () => {} },
      }) } },
    };
    const cleanup = contribute(client as any);
    try {
      await vi.advanceTimersByTimeAsync(1); expect(added).toHaveLength(0);
      plans = [{ agentId: "a", workspaceId: "w", planId: "first", state: "active" }, { agentId: "b", workspaceId: "w", planId: "other", state: "active" }];
      await vi.advanceTimersByTimeAsync(1000); expect(added.map(p => p.agentId)).toEqual(["a", "b"]);
      plans = plans.slice(1);
      await vi.advanceTimersByTimeAsync(1000); expect(removed).toEqual(["a"]);
      plans.push({ agentId: "a", workspaceId: "w", planId: "new" });
      await vi.advanceTimersByTimeAsync(1000); expect(added.map(p => p.agentId)).toEqual(["a", "b", "a"]);
      expect(added[0].button.behavior.kind).toBe("popover");
      plans = plans.map(p => p.agentId === "b" ? { ...p, state: "completed" } : p);
      await vi.advanceTimersByTimeAsync(1000);
      expect(added.find(p => p.agentId === "b").button.label).toContain("已完成");
      expect(removed).toEqual(["a"]); expect(added).toHaveLength(3);
    } finally { await cleanup(); }
    expect(release).toHaveBeenCalledOnce();
    const count = added.length; await vi.advanceTimersByTimeAsync(3000); expect(added).toHaveLength(count);
  });
  it("does not add pills after disposal when visibility RPC resolves late", async () => {
    let finish!: (value: any) => void;
    const add = vi.fn();
    const cleanup = contribute({
      rpc: () => new Promise(resolve => { finish = resolve; }), addTimelineRenderer: () => () => {}, addComposerPill: add,
      paseo: { agents: { list: async () => ({ entries: [], pageInfo: {}, subscription: { release: async () => {}, subscribe: () => () => {} } }) } },
    } as any);
    await cleanup(); finish({ plans: [{ agentId: "a", workspaceId: "w", planId: "p" }] });
    await Promise.resolve(); expect(add).not.toHaveBeenCalled();
  });
});
