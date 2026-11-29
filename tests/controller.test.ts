import { describe, expect, it } from "vitest";
import { PlanController } from "../server/controller";
import type { Card } from "../shared/contracts";
import { parseMarkdownPlan, type Plan } from "../shared/plan";

function setup() {
  const writes: Array<{ id: string; card: Card }> = [];
  const controller = new PlanController(async (id, card) => { writes.push({ id, card }); });
  return { controller, writes };
}
const plan = (text: string) => parseMarkdownPlan(`- [ ] ${text}`, "p.md");
describe("per-agent plan controller", () => {
  it("updates in place and suppresses identical snapshots", async () => {
    const { controller: c, writes } = setup();
    await c.native("a", [{ text: "Build", completed: false }]);
    await c.native("a", [{ text: "Build", completed: false }]);
    await c.native("a", [{ text: "Build", completed: true }]);
    expect(writes).toHaveLength(2);
    expect(c.get("a")?.tasks[0]?.status).toBe("completed");
  });
  it("isolates sources and restores latest native state on auto", async () => {
    const { controller: c } = setup();
    await c.file("a", "p.md", plan("file"));
    await c.native("a", [{ text: "native", completed: true }]);
    await c.native("b", [{ text: "other", completed: false }]);
    expect(c.get("a")?.tasks[0]?.text).toBe("file");
    expect(c.get("b")?.tasks[0]?.text).toBe("other");
    await c.auto("a");
    expect(c.get("a")?.tasks[0]?.text).toBe("native");
  });
  it("ignores stale file reads after source changes", async () => {
    const { controller: c } = setup();
    await c.file("a", "old.md", plan("old"));
    let resolve!: (p: Plan) => void;
    const pending = c.refresh("a", () => new Promise<Plan>(r => { resolve = r; }));
    await c.file("a", "new.md", plan("new"));
    resolve(plan("stale")); await pending;
    expect(c.get("a")?.tasks[0]?.text).toBe("new");
  });
  it("ignores older reads of the same file", async () => {
    const { controller: c } = setup();
    await c.file("a", "p.md", plan("initial"));
    let resolve!: (p: Plan) => void;
    const pending = c.refresh("a", () => new Promise<Plan>(r => { resolve = r; }));
    await c.refresh("a", async () => plan("latest"));
    resolve(plan("stale")); await pending;
    expect(c.get("a")?.tasks[0]?.text).toBe("latest");
  });
  it("retains last valid state on read error and clears warning after recovery", async () => {
    const { controller: c } = setup();
    await c.file("a", "p.md", plan("keep"));
    await c.refresh("a", async () => { throw new Error("missing"); });
    expect(c.get("a")?.tasks[0]?.text).toBe("keep");
    expect(c.get("a")?.warning).toContain("missing");
    await c.refresh("a", async () => plan("recovered"));
    expect(c.get("a")?.warning).toBeUndefined();
  });
  it("accepts clearing a plan and cancels pending reads when removed", async () => {
    const { controller: c, writes } = setup();
    await c.native("a", [{ text: "old", completed: true }]);
    await c.native("a", []);
    expect(c.get("a")?.tasks).toEqual([]);
    await c.file("a", "p.md", plan("old"));
    let resolve!: (p: Plan) => void;
    const pending = c.refresh("a", () => new Promise<Plan>(r => { resolve = r; }));
    c.remove("a"); const count = writes.length;
    resolve(plan("stale")); await pending;
    expect(writes).toHaveLength(count);
    expect(c.get("a")).toBeNull();
  });
});
