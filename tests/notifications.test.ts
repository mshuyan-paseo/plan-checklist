import { mkdtemp, mkdir, writeFile, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NotificationService } from "../server/notifications";
import type { Api } from "../server/runtime";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "plan-notifications-"));
  const project = join(root, "project"); await mkdir(project);
  const api = { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { id, cwd: project, workspaceId: "workspace", archivedAt: null } }) }) } } as unknown as Api;
  const state = join(root, "lifecycle.json");
  const service = new NotificationService(state, api);
  async function message(agentId = "a", time = 1, path = join(project, `${agentId}-${randomUUID()}.md`)) {
    const planId = randomUUID();
    await writeFile(path, `# ${agentId}\n- [ ] 待执行`);
    const meta = { version: 1, agentId, planId, path, createdAt: time };
    await writeFile(`${path}.paseo-plan.json`, JSON.stringify(meta));
    return { ...meta, event: "start" as const, requestId: randomUUID() };
  }
  return { root, project, api, service, state, message };
}

describe("notified plan lifecycle", () => {
  it("starts empty, isolates sessions and does not use legacy bindings", async () => {
    const f = await fixture();
    try {
      expect(await f.service.list()).toEqual([]);
      expect((await f.service.control({ agentId: "a", action: "get" })).visible).toBe(false);
      const a = await f.message("a"), b = await f.message("b");
      await f.service.notify(a); await f.service.notify(b);
      expect((await f.service.list()).map(p => p.agentId).sort()).toEqual(["a", "b"]);
      expect((await f.service.control({ agentId: "a", action: "get" })).card?.source).toEqual({ kind: "file", path: a.path });
      expect((await f.service.control({ agentId: "b", action: "get" })).card?.title).toBe("b");
    } finally { f.service.dispose(); }
  });
  it("completion remains visible until explicit close, which persists across restart", async () => {
    const f = await fixture(); const m = await f.message();
    try {
      await f.service.notify(m);
      await expect(f.service.notify({ ...m, event: "complete" })).rejects.toThrow(/未完成/);
      await writeFile(m.path, "# Done\n- [x] 完成");
      await f.service.notify({ ...m, event: "complete" });
      const finished = await f.service.control({ agentId: "a", action: "get" });
      expect(finished.visible).toBe(true); expect(finished.plan?.state).toBe("completed");
      await f.service.control({ agentId: "a", action: "close", planId: m.planId });
      await f.service.notify(m);
      expect(await f.service.list()).toEqual([]);
    } finally { f.service.dispose(); }
    const restored = new NotificationService(f.state, f.api);
    try {
      const result = await restored.control({ agentId: "a", action: "get" });
      expect(result.visible).toBe(false); expect(result.plan?.state).toBe("closed");
    } finally { restored.dispose(); }
  });
  it("only new plan IDs reappear; late close/start/complete cannot replace the new plan", async () => {
    const f = await fixture(); const old = await f.message("a", 1), next = await f.message("a", 2);
    try {
      await f.service.notify(old);
      await writeFile(old.path, "- [x] old done"); await f.service.notify({ ...old, event: "complete" });
      await f.service.control({ agentId: "a", action: "close", planId: old.planId });
      await f.service.notify(next);
      await f.service.notify(old);
      await writeFile(old.path, "- [x] old complete");
      await f.service.notify({ ...old, event: "complete" });
      const result = await f.service.control({ agentId: "a", action: "close", planId: old.planId });
      expect(result.plan?.id).toBe(next.planId); expect(result.visible).toBe(true);
      const unseen = await f.message("a", 0);
      await expect(f.service.notify(unseen)).rejects.toThrow(/过期/);
    } finally { f.service.dispose(); }
  });
  it("updates the bound file but never reopens a closed plan", async () => {
    const f = await fixture(); const m = await f.message();
    try {
      await f.service.notify(m);
      await writeFile(m.path, "# Changed\n- [x] first\n- [~] second");
      await expect.poll(async () => (await f.service.control({ agentId: "a", action: "get" })).card?.tasks.length, { timeout: 3000 }).toBe(2);
      const unfinished = await readFile(m.path, "utf8");
      await f.service.control({ agentId: "a", action: "close", planId: m.planId });
      expect(await readFile(m.path, "utf8")).toBe(unfinished);
      const ledger = JSON.parse(await readFile(f.state, "utf8"));
      expect(ledger.agents.a.plans[m.planId].card.tasks.map((t: any) => t.status)).toEqual(["completed", "in_progress"]);
      await writeFile(m.path, "# Updated again\n- [ ] more");
      await f.service.control({ agentId: "a", action: "refresh" });
      expect(await f.service.list()).toEqual([]);
    } finally { f.service.dispose(); }
  });
  it("keeps automated completion strict but allows explicit close with unchecked steps", async () => {
    const f = await fixture(); const m = await f.message();
    try {
      await f.service.notify(m);
      await writeFile(m.path, "# P\n### Phase 1: Build\n- [ ] unfinished\n- **Status:** complete");
      await expect(f.service.notify({ ...m, event: "complete" })).rejects.toThrow(/未完成/);
      await writeFile(m.path, "# P\n- [x] done"); await f.service.notify({ ...m, event: "complete" });
      expect((await f.service.list())[0]?.state).toBe("completed");
      await writeFile(m.path, "# P\n- [x] done\n- [ ] new work");
      await f.service.control({ agentId: "a", action: "refresh" });
      expect((await f.service.control({ agentId: "a", action: "get" })).plan?.state).toBe("active");
      const markdown = await readFile(m.path, "utf8");
      const closed = await f.service.control({ agentId: "a", action: "close", planId: m.planId });
      expect(closed.visible).toBe(false); expect(closed.plan?.state).toBe("closed");
      expect(await readFile(m.path, "utf8")).toBe(markdown);
      await f.service.notify({ ...m, event: "complete" });
      expect(await f.service.list()).toEqual([]);
    } finally { f.service.dispose(); }
  });
  it("manually closes an active incomplete plan even after its source becomes unreadable", async () => {
    const f = await fixture(); const m = await f.message();
    try {
      await f.service.notify(m);
      await writeFile(`${m.path}.paseo-plan.json`, "invalid identity");
      const warned = await f.service.control({ agentId: "a", action: "refresh" });
      expect(warned.card?.warning).toContain("同步失败");
      const closed = await f.service.control({ agentId: "a", action: "close", planId: m.planId });
      expect(closed.visible).toBe(false); expect(closed.plan?.state).toBe("closed");
      const ledger = JSON.parse(await readFile(f.state, "utf8"));
      expect(ledger.agents.a.plans[m.planId].card.tasks[0].status).toBe("pending");
      expect(ledger.agents.a.plans[m.planId].closedAt).toBeTruthy();
    } finally { await f.service.dispose(); }
    const restored = new NotificationService(f.state, f.api);
    try { await restored.restore(); expect(await restored.list()).toEqual([]); }
    finally { await restored.dispose(); }
  });
  it("does not let a manual close for another session or old plan close the current plan", async () => {
    const f = await fixture(); const a = await f.message("a", 1), b = await f.message("b", 1), next = await f.message("a", 2);
    try {
      await f.service.notify(a); await f.service.notify(b);
      await expect(f.service.control({ agentId: "a", action: "close", planId: b.planId })).rejects.toThrow(/标识/);
      await f.service.notify(next);
      const result = await f.service.control({ agentId: "a", action: "close", planId: a.planId });
      expect(result.visible).toBe(true); expect(result.plan?.id).toBe(next.planId);
      expect((await f.service.list()).map(p => p.agentId).sort()).toEqual(["a", "b"]);
    } finally { await f.service.dispose(); }
  });
  it("rejects other owners, paths outside the project and malformed state", async () => {
    const f = await fixture(); const m = await f.message();
    try {
      await expect(f.service.notify({ ...m, agentId: "b" })).rejects.toThrow(/归属/);
      const outside = await f.message("a", 1, join(f.root, "outside.md"));
      await expect(f.service.notify(outside)).rejects.toThrow(/项目/);
      const link = join(f.project, "linked.md");
      try { await symlink(outside.path, link); await expect(f.service.notify({ ...outside, path: link })).rejects.toThrow(/项目/); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e; }
      expect(await f.service.list()).toEqual([]);
    } finally { f.service.dispose(); }
    const bad = join(f.root, "bad.json"); await writeFile(bad, "invalid");
    const invalid = new NotificationService(bad, f.api);
    try { await expect(invalid.list()).rejects.toThrow(); expect(await readFile(bad, "utf8")).toBe("invalid"); }
    finally { invalid.dispose(); }
  });
  it("guards same-path new plan contents until that new plan is notified", async () => {
    const f = await fixture(); const m = await f.message("a", 1);
    try {
      await f.service.notify(m);
      const next = await f.message("a", 2, m.path);
      await writeFile(next.path, "# NEW PLAN\n- [ ] secret new step");
      await f.service.control({ agentId: "a", action: "refresh" });
      const before = await f.service.control({ agentId: "a", action: "get" });
      expect(before.plan?.id).toBe(m.planId); expect(before.card?.title).toBe("a");
      expect(before.card?.warning).toContain("归属");
      await f.service.notify(next);
      expect((await f.service.control({ agentId: "a", action: "get" })).card?.title).toBe("NEW PLAN");
    } finally { f.service.dispose(); }
  });
});
