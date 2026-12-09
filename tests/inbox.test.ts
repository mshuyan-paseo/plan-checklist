import * as fs from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { NotificationInbox } from "../server/inbox";
import { atomicJson, NotificationService, type Api } from "../server/notifications";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, watch: vi.fn(actual.watch) };
});

async function apiFor(cwd: string): Promise<Api> {
  return { agents: { ref: () => ({ refresh: async () => ({ agent: { cwd, workspaceId: "w", archivedAt: null } }) }) } } as unknown as Api;
}
async function registerPlan(project: string, agentId: string) {
  const path = join(project, "task_plan.md");
  const identity = { version: 1, agentId, planId: randomUUID(), path, createdAt: Date.now() };
  await writeFile(path, "- [ ] 待办");
  await atomicJson(`${path}.paseo-plan.json`, identity);
  return identity;
}
async function receipt(root: string, requestId: string) {
  try { return JSON.parse(await readFile(join(root, "receipts", `${requestId}.json`), "utf8")) as { ok: boolean }; }
  catch { return undefined; }
}

async function enqueueInbox(
  root: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const requestId = String(payload.requestId);
  await mkdir(join(root, "inbox"), { recursive: true });
  await atomicJson(join(root, "inbox", `${requestId}.json`), payload);
  return JSON.parse(await readFile(join(root, "inbox", `${requestId}.json`), "utf8")) as Record<string, unknown>;
}

describe("skill notification transport", () => {
  it("processes inbox start, receipt, stable retries, reset, completion, and cross-agent rejection", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-skill-"));
    const project = join(root, "project");
    const home = join(root, "home");
    const inboxRoot = join(home, "plugin-settings", "plan-checklist");
    await mkdir(project);
    const api = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, cwd: project, workspaceId: "w", archivedAt: null } }),
        }),
      },
    } as unknown as Api;
    const service = new NotificationService(join(inboxRoot, "lifecycle.json"), api);
    const inbox = new NotificationInbox(inboxRoot, service);
    await inbox.start();

    const planPath = join(project, "task_plan.md");
    const planId = randomUUID();
    const createdAt = Date.now();
    await writeFile(planPath, "# 脚本实测\n- [ ] 实现");
    await atomicJson(`${planPath}.paseo-plan.json`, {
      version: 1,
      agentId: "agent-a",
      planId,
      path: planPath,
      createdAt,
    });

    try {
      expect(await service.list()).toEqual([]);

      const reqStart = randomUUID();
      await enqueueInbox(inboxRoot, {
        version: 1,
        event: "start",
        requestId: reqStart,
        agentId: "agent-a",
        planId,
        path: planPath,
        createdAt,
      });
      await inbox.scan();
      const r1 = JSON.parse(await readFile(join(inboxRoot, "receipts", `${reqStart}.json`), "utf8")) as {
        ok: boolean;
        visible: boolean;
        planId: string;
      };
      expect(r1.ok).toBe(true);
      expect(r1.visible).toBe(true);
      expect(r1.planId).toBe(planId);

      await writeFile(planPath, "# 脚本实测\n- [x] 实现");
      const reqComplete1 = randomUUID();
      await enqueueInbox(inboxRoot, {
        version: 1,
        event: "complete",
        requestId: reqComplete1,
        agentId: "agent-a",
        planId,
        path: planPath,
        createdAt,
      });
      await inbox.scan();
      expect(JSON.parse(await readFile(join(inboxRoot, "receipts", `${reqComplete1}.json`), "utf8")).ok).toBe(true);

      await service.control({ agentId: "agent-a", action: "close", planId });

      // Retrying start with the same planId after explicit close keeps it hidden.
      const reqRetry = randomUUID();
      await enqueueInbox(inboxRoot, {
        version: 1,
        event: "start",
        requestId: reqRetry,
        agentId: "agent-a",
        planId,
        path: planPath,
        createdAt,
      });
      await inbox.scan();
      const rRetry = JSON.parse(await readFile(join(inboxRoot, "receipts", `${reqRetry}.json`), "utf8")) as {
        ok: boolean;
        visible: boolean;
        planId: string;
      };
      expect(rRetry.planId).toBe(planId);
      expect(rRetry.visible).toBe(false);

      // New planId re-opens the panel.
      const nextPlanId = randomUUID();
      const nextCreatedAt = createdAt + 10;
      await atomicJson(`${planPath}.paseo-plan.json`, {
        version: 1,
        agentId: "agent-a",
        planId: nextPlanId,
        path: planPath,
        createdAt: nextCreatedAt,
      });
      const reqFresh = randomUUID();
      await enqueueInbox(inboxRoot, {
        version: 1,
        event: "start",
        requestId: reqFresh,
        agentId: "agent-a",
        planId: nextPlanId,
        path: planPath,
        createdAt: nextCreatedAt,
      });
      await inbox.scan();
      const rFresh = JSON.parse(await readFile(join(inboxRoot, "receipts", `${reqFresh}.json`), "utf8")) as {
        ok: boolean;
        visible: boolean;
        planId: string;
      };
      expect(rFresh.planId).not.toBe(planId);
      expect(rFresh.visible).toBe(true);

      // Complete new plan and reject mismatched agent ownership.
      const reqComplete2 = randomUUID();
      await enqueueInbox(inboxRoot, {
        version: 1,
        event: "complete",
        requestId: reqComplete2,
        agentId: "agent-a",
        planId: nextPlanId,
        path: planPath,
        createdAt: nextCreatedAt,
      });
      await inbox.scan();
      expect(JSON.parse(await readFile(join(inboxRoot, "receipts", `${reqComplete2}.json`), "utf8")).ok).toBe(true);
      expect((await service.control({ agentId: "agent-a", action: "get" })).plan?.state).toBe("completed");

      const reqOther = randomUUID();
      await enqueueInbox(inboxRoot, {
        version: 1,
        event: "start",
        requestId: reqOther,
        agentId: "other",
        planId: nextPlanId,
        path: planPath,
        createdAt: nextCreatedAt,
      });
      await inbox.scan();
      expect(JSON.parse(await readFile(join(inboxRoot, "receipts", `${reqOther}.json`), "utf8")).ok).toBe(false);
    } finally {
      await inbox.dispose();
      await service.dispose();
    }
  }, 15000);

  it("writes a rejection receipt for malformed requests and survives a second scan", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-bad-notification-"));
    const service = new NotificationService(join(root, "state.json"), {} as Api);
    const inbox = new NotificationInbox(root, service);
    const requestId = randomUUID();
    await mkdir(join(root, "inbox"), { recursive: true });
    await writeFile(join(root, "inbox", `${requestId}.json`), JSON.stringify({ requestId, event: "start", unexpected: true }));
    try {
      await inbox.start();
      const receipt = JSON.parse(await readFile(join(root, "receipts", `${requestId}.json`), "utf8"));
      expect(receipt.ok).toBe(false);
      await inbox.scan();
      expect(await service.list()).toEqual([]);
    } finally {
      await inbox.dispose();
      await service.dispose();
    }
  });

  it("orders offline start before complete even when random filenames sort backwards", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-backlog-"));
    const path = join(root, "task_plan.md");
    const planId = randomUUID();
    const api = {
      agents: { ref: () => ({ refresh: async () => ({ agent: { cwd: root, workspaceId: "w", archivedAt: null } }) }) },
    } as unknown as Api;
    const service = new NotificationService(join(root, "ledger.json"), api);
    const inbox = new NotificationInbox(root, service);
    const identity = { version: 1, agentId: "a", planId, path, createdAt: 1 };
    const start = "ffffffff-ffff-4fff-afff-ffffffffffff";
    const complete = "00000000-0000-4000-a000-000000000000";
    await writeFile(path, "- [x] done");
    await writeFile(`${path}.paseo-plan.json`, JSON.stringify(identity));
    await mkdir(join(root, "inbox"));
    await writeFile(join(root, "inbox", `${start}.json`), JSON.stringify({ ...identity, event: "start", requestId: start }));
    await writeFile(join(root, "inbox", `${complete}.json`), JSON.stringify({ ...identity, event: "complete", requestId: complete }));
    try {
      await inbox.start();
      expect((await service.control({ agentId: "a", action: "get" })).plan?.state).toBe("completed");
    } finally {
      await inbox.dispose();
      await service.dispose();
    }
  });

  it("delivers a notification the skill writes while the plugin is idle, then stops watching when disposed", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-inbox-watch-"));
    const project = join(root, "project"); await mkdir(project);
    const service = new NotificationService(join(root, "ledger.json"), await apiFor(project));
    const inbox = new NotificationInbox(root, service);
    await inbox.start();
    const identity = await registerPlan(project, "a");
    try {
      const first = randomUUID();
      await enqueueInbox(root, { ...identity, event: "start", requestId: first });
      await expect.poll(() => receipt(root, first), { timeout: 4000 }).toMatchObject({ ok: true, visible: true });
    } finally {
      await inbox.dispose();
      await service.dispose();
    }
    // Nothing watches the directory any more, so a later notification waits for the next start.
    const late = randomUUID();
    await enqueueInbox(root, { ...identity, event: "complete", requestId: late });
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(await receipt(root, late)).toBeUndefined();
  });

  it("falls back to a slow scan where the directory cannot be watched", async () => {
    vi.mocked(fs.watch).mockImplementationOnce(() => { throw new Error("EPERM: operation not permitted, watch"); });
    const root = await mkdtemp(join(tmpdir(), "plan-inbox-fallback-"));
    const project = join(root, "project"); await mkdir(project);
    const service = new NotificationService(join(root, "ledger.json"), await apiFor(project));
    const inbox = new NotificationInbox(root, service);
    const identity = await registerPlan(project, "a");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await inbox.start();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("定时扫描"), expect.stringContaining("EPERM"));
      const requestId = randomUUID();
      await enqueueInbox(root, { ...identity, event: "start", requestId });
      await expect.poll(() => receipt(root, requestId), { timeout: 4000 }).toMatchObject({ ok: true });
    } finally {
      await inbox.dispose(); await service.dispose(); error.mockRestore();
    }
  });
});
