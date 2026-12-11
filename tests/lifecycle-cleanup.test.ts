// fix-r4 C4 regression: every shutdown exit must release BOTH the inbox and the ledger service.
// A scan that fails while plugin stop is waiting on it must not skip service.dispose() and leak
// the file watches restore() built. The failing readdir is injected at a controlled scheduling
// point (a deferred the test rejects), so no timing is guessed.
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlanChecklistServer } from "../index.server";
import type { Api } from "../server/notifications";
import type { PlanView } from "../shared/contracts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, watchFile: vi.fn(actual.watchFile), unwatchFile: vi.fn(actual.unwatchFile) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});
const readdirMock = () => vi.mocked(fsp.readdir);
afterEach(() => { readdirMock().mockClear(); });

type HookFn = (...args: any[]) => any;
const CONTROL = "plan-checklist.control";
const errno = (code: string) => Object.assign(new Error(`${code}: simulated directory failure`), { code });
const watchCount = (path: string) => vi.mocked(fs.watchFile).mock.calls.filter(([watched]) => watched === path).length;
const ledgerOf = (home: string) => join(home, "plugin-settings", "plan-checklist", "lifecycle.json");

function createHarness(project: string) {
  const hooks = new Map<string, HookFn>(), handlers = new Map<string, HookFn>();
  const server = {
    addHook(name: string, fn: HookFn) { hooks.set(name, fn); return () => hooks.delete(name); },
    handle(contract: { name: string }, fn: HookFn) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext;
  const api = {
    agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { id, cwd: project, workspaceId: "ws-1", archivedAt: null } }) }) },
  } as unknown as Api;
  return { hooks, handlers, server, api };
}
const CONTROL_CALL = (f: { handlers: Map<string, HookFn>; api: Api }, agentId: string) =>
  f.handlers.get(CONTROL)!({ agentId, action: "get" }, { paseo: f.api }) as Promise<PlanView>;

/** A persisted ledger with one live served plan, so ensure()'s restore() builds a real file watch. */
async function setup(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project"), home = join(root, "home");
  await mkdir(project, { recursive: true });
  const planPath = join(project, "task_plan.md"), planId = randomUUID();
  await writeFile(planPath, "# Plan\n- [ ] step\n");
  await writeFile(`${planPath}.paseo-plan.json`, JSON.stringify({ version: 1, agentId: "agent-a", planId, path: planPath, createdAt: 1 }));
  const settings = join(home, "plugin-settings", "plan-checklist");
  await mkdir(settings, { recursive: true });
  await writeFile(ledgerOf(home), JSON.stringify({ version: 1, agents: {
    "agent-a": { workspaceId: "ws-1", activePlanId: planId, plans: {
      [planId]: { path: planPath, createdAt: 1, status: "active", card: { title: "a", tasks: [], source: { kind: "file", path: planPath } } },
    } },
  } }));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const harness = createHarness(project);
  const cleanup = createPlanChecklistServer(harness.server);
  return {
    root, project, home, planPath, ...harness, cleanup,
    async dispose() {
      await cleanup();
      // Test hygiene: never leave a real stat poll running, whatever the assertions found.
      vi.mocked(fs.unwatchFile)(planPath);
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("shutdown releases every resource on every exit (fix-r4 C4)", () => {
  it("plugin stop resolves and releases file watches even when an inbox scan fails mid-flight", async () => {
    const f = await setup("plan-stop-failing-scan-");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await CONTROL_CALL(f, "agent-a"); // ensure: restore() builds the watch, the inbox starts
      expect(watchCount(f.planPath)).toBe(1);

      // Park the next inbox scan inside readdir, then let a real directory event trigger it.
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { entered = resolve; });
      let fail!: (error: unknown) => void;
      const hang = new Promise<string[]>((_, reject) => { fail = reject; });
      readdirMock().mockImplementationOnce((() => { entered(); return hang; }) as unknown as typeof fsp.readdir);
      await writeFile(join(f.home, "plugin-settings", "plan-checklist", "inbox", `${randomUUID()}.json`),
        JSON.stringify({ version: 1, event: "start", requestId: randomUUID(), agentId: "agent-a", planId: randomUUID(), path: f.planPath, createdAt: 2 }));
      await gate; // the scan triggered by the directory event is now in flight

      const stopped = f.cleanup();
      // Let stop advance through its resolved awaits so it is parked on the in-flight scan.
      await new Promise(resolve => setTimeout(resolve, 0));
      fail(errno("EACCES")); // the late failure arrives while stop waits

      await expect(stopped).resolves.toBeUndefined();
      expect(vi.mocked(fs.unwatchFile)).toHaveBeenCalledWith(f.planPath, expect.any(Function));
      // The scan failure is still reported with the inbox's own log prefix (now the throttled
      // failure log inside scan(), which also drives the backoff rescan; disposal cancels it).
      expect(error.mock.calls.some(([first]) => String(first).includes("[plan-checklist] inbox:"))).toBe(true);
    } finally { error.mockRestore(); await f.dispose(); }
  }, 15000);

  it("a failed first start disposes both halves and the next start begins fresh", async () => {
    const f = await setup("plan-start-failure-cleanup-");
    try {
      readdirMock().mockImplementationOnce(async () => { throw errno("EACCES"); });
      await expect(CONTROL_CALL(f, "agent-a")).rejects.toThrow(/EACCES/);
      // The watch restore() built before the inbox failed must be released by the rollback.
      expect(vi.mocked(fs.unwatchFile)).toHaveBeenCalledWith(f.planPath, expect.any(Function));
      expect(JSON.parse(await readFile(ledgerOf(f.home), "utf8")).agents["agent-a"].retiredAt).toBeUndefined();

      vi.mocked(fs.watchFile).mockClear();
      const view = await CONTROL_CALL(f, "agent-a"); // the repaired start creates fresh instances
      expect(view.visible).toBe(true);
      expect(watchCount(f.planPath)).toBe(1);
    } finally { await f.dispose(); }
  }, 15000);
});