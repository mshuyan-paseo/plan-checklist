import { mkdtemp, writeFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { readPlan, StateFile, watchPlan } from "../server/files";

describe("real plan files", () => {
  it("reads UTF-8 files and rejects directories and oversized files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-plan-test-"));
    const file = join(dir, "plan.md");
    await writeFile(file, "# 计划\n- [x] 完成");
    expect((await readPlan(file)).tasks[0]?.status).toBe("completed");
    await expect(readPlan(dir)).rejects.toThrow();
    await writeFile(file, "a".repeat(512 * 1024 + 1));
    await expect(readPlan(file)).rejects.toThrow(/大|limit/);
  });
  it("persists snapshots and restores them without dropping other agents", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-plan-store-"));
    const path = join(dir, "state.json");
    const store = new StateFile(path);
    const card = { title: "P", tasks: [], source: { kind: "file" as const, path: "p.md" } };
    await Promise.all([store.set("a", card), store.set("b", card)]);
    expect(Object.keys(await new StateFile(path).load()).sort()).toEqual(["a", "b"]);
  });
  it("does not overwrite invalid persisted state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-plan-invalid-"));
    const path = join(dir, "state.json");
    await writeFile(path, "broken");
    await expect(new StateFile(path).load()).rejects.toThrow();
  });
  it("observes atomic file replacements and releases its watcher", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-plan-watch-"));
    const file = join(dir, "p.md");
    await writeFile(file, "- [ ] before");
    let calls = 0;
    let changed!: () => void;
    const event = new Promise<void>(resolve => { changed = resolve; });
    const stop = watchPlan(file, () => { calls++; changed(); });
    try {
      await writeFile(join(dir, "new.md"), "- [x] after");
      await rename(join(dir, "new.md"), file);
      await Promise.race([event, new Promise((_, reject) => setTimeout(() => reject(new Error("watch timeout")), 3000))]);
      expect((await readPlan(file)).tasks[0]?.status).toBe("completed");
    } finally { stop(); }
    const previous = calls;
    await writeFile(file, "- [ ] stopped");
    await new Promise(r => setTimeout(r, 250));
    expect(calls).toBe(previous);
  });
});
