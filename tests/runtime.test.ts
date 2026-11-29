import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { PlanRuntime, type Api } from "../server/runtime";
import type { Card } from "../shared/contracts";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "paseo-plan-runtime-"));
  const listeners = new Map<string, (event: any) => void>();
  const writes: Array<{ id: string; row: { id: string; data: Card } }> = [];
  const native = { type: "todo", items: [{ text: "native", completed: false }] };
  let history: () => Promise<any> = async () => ({ entries: [{ item: native, seqStart: 1 }], hasOlder: false, error: null, epoch: "test" });
  const api = { agents: { ref: (id: string) => ({
    refresh: async () => ({ agent: { id, cwd: dir, archivedAt: null } }),
    timeline: {
      refetch: () => history(),
      append: async (row: any) => { writes.push({ id, row }); return { seq: writes.length, epoch: "test" }; },
      subscribe: (listener: (event: any) => void) => {
        listeners.set(id, listener);
        const release = () => { listeners.delete(id); };
        return Object.assign(release, { ready: Promise.resolve(), release: async () => release() });
      },
    },
  }) } } as unknown as Api;
  const runtime = new PlanRuntime(join(dir, "state.json"));
  return { runtime, api, writes, listeners, dir, setHistory: (read: typeof history) => { history = read; } };
}
describe("SDK runtime boundary", () => {
  it("observes native updates and reuses the same canonical row ID", async () => {
    const { runtime: r, api, writes, listeners } = await fixture();
    try {
      await r.control({ agentId: "a", action: "get" }, api);
      expect(writes.at(-1)?.row.data.tasks[0]?.text).toBe("native");
      listeners.get("a")?.({ event: { type: "timeline", item: { type: "todo", items: [{ text: "done", completed: true }] } } });
      await expect.poll(() => writes.at(-1)?.row.data.tasks[0]?.status).toBe("completed");
      expect(new Set(writes.map(w => w.row.id)).size).toBe(1);
    } finally { r.dispose(); }
    expect(listeners.size).toBe(0);
  });
  it("binds a relative file and keeps native events from replacing it", async () => {
    const { runtime: r, api, listeners, dir } = await fixture();
    await writeFile(join(dir, "plan.md"), "# File\n- [x] 文件任务");
    try {
      const result = await r.control({ agentId: "a", action: "file", path: "plan.md" }, api);
      expect(result.card?.source).toEqual({ kind: "file", path: join(dir, "plan.md") });
      listeners.get("a")?.({ event: { type: "timeline", item: { type: "todo", items: [] } } });
      expect((await r.control({ agentId: "a", action: "get" }, api)).card?.title).toBe("File");
      expect((await r.control({ agentId: "a", action: "auto" }, api)).card?.tasks).toEqual([]);
    } finally { r.dispose(); }
  });
  it("restores a file binding and last snapshot when the file is missing", async () => {
    const { runtime: r, api, dir } = await fixture();
    await writeFile(join(dir, "plan.md"), "# Restore\n- [x] keep");
    await r.control({ agentId: "a", action: "file", path: "plan.md" }, api);
    r.dispose();
    // Rename outside the watched path to simulate a temporary unavailable plan after restart.
    const { rename } = await import("node:fs/promises");
    await rename(join(dir, "plan.md"), join(dir, "saved.md"));
    const restored = new PlanRuntime(join(dir, "state.json"));
    try {
      const result = await restored.control({ agentId: "a", action: "get" }, api);
      expect(result.card?.tasks[0]?.text).toBe("keep");
      expect(result.card?.warning).toContain("同步失败");
    } finally { restored.dispose(); }
  });
  it("does not allow an older recovery to overwrite a newer replacement", async () => {
    const { runtime: r, api, listeners, writes, setHistory } = await fixture();
    try {
      await r.control({ agentId: "a", action: "get" }, api);
      let resolveOld!: (page: any) => void;
      setHistory(() => new Promise(resolve => { resolveOld = resolve; }));
      listeners.get("a")?.({ event: { type: "replacement", epoch: "old" } });
      const page = (text: string, epoch: string) => ({ entries: [{ item: { type: "todo", items: [{ text, completed: false }] }, seqStart: 1 }], hasOlder: false, error: null, epoch });
      setHistory(async () => page("newest", "new"));
      listeners.get("a")?.({ event: { type: "replacement", epoch: "new" } });
      await expect.poll(() => writes.at(-1)?.row.data.tasks[0]?.text).toBe("newest");
      resolveOld(page("obsolete", "old"));
      await new Promise(resolve => setTimeout(resolve, 30));
      expect((await r.control({ agentId: "a", action: "get" }, api)).card?.tasks[0]?.text).toBe("newest");
    } finally { r.dispose(); }
  });
  it("clears the native plan when a replacement has no todo history", async () => {
    const { runtime: r, api, listeners, writes, setHistory } = await fixture();
    try {
      await r.control({ agentId: "a", action: "get" }, api);
      setHistory(async () => ({ entries: [], hasOlder: false, error: null, epoch: "empty" }));
      listeners.get("a")?.({ event: { type: "replacement", epoch: "empty" } });
      await expect.poll(() => writes.at(-1)?.row.data.tasks, { timeout: 500 }).toEqual([]);
    } finally { r.dispose(); }
  });
  it("does not combine history pages from different epochs", async () => {
    const { runtime: r, api, listeners, setHistory } = await fixture();
    try {
      await r.control({ agentId: "a", action: "get" }, api);
      let reads = 0;
      setHistory(async () => ++reads === 1
        ? { entries: [], hasOlder: true, startCursor: { epoch: "first", seq: 9 }, error: null, epoch: "first" }
        : { entries: [{ item: { type: "todo", items: [{ text: "mixed epoch", completed: false }] }, seqStart: 1 }], hasOlder: false, error: null, epoch: "different" });
      listeners.get("a")?.({ event: { type: "replacement", epoch: "first" } });
      await expect.poll(() => reads).toBe(2);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect((await r.control({ agentId: "a", action: "get" }, api)).card?.tasks[0]?.text).toBe("native");
    } finally { r.dispose(); }
  });
  it("republishes an unchanged native card after timeline replacement removes it", async () => {
    const { runtime: r, api, listeners, writes } = await fixture();
    try {
      await r.control({ agentId: "a", action: "get" }, api);
      const previous = writes.length;
      listeners.get("a")?.({ event: { type: "replacement", epoch: "test" } });
      await expect.poll(() => writes.length, { timeout: 500 }).toBe(previous + 1);
      expect(writes.at(-1)?.row.data.tasks[0]?.text).toBe("native");
    } finally { r.dispose(); }
  });
  it("restores an unchanged file card after timeline replacement", async () => {
    const { runtime: r, api, listeners, writes, dir } = await fixture();
    try {
      await writeFile(join(dir, "plan.md"), "# File\n- [x] file task");
      await r.control({ agentId: "a", action: "file", path: "plan.md" }, api);
      const previous = writes.length;
      listeners.get("a")?.({ event: { type: "replacement", epoch: "test" } });
      await expect.poll(() => writes.length, { timeout: 500 }).toBe(previous + 1);
      expect(writes.at(-1)?.row.data.tasks[0]?.text).toBe("file task");
    } finally { r.dispose(); }
  });
});
