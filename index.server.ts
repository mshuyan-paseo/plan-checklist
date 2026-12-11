import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { planRpc, planSubscription } from "./shared/contracts";
import { createPlanChecklistTools, PLAN_CHECKLIST_PROMPT, shouldInjectPlanTools } from "./server/agent-tools";
import { NotificationInbox } from "./server/inbox";
import { NotificationService, type Api } from "./server/notifications";

export function createPlanChecklistServer(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const root = join(home, "plugin-settings", "plan-checklist");
  let service: NotificationService | undefined;
  let inbox: NotificationInbox | undefined;
  let starting: Promise<void> | undefined;
  let disposed = false;

  async function ensure(paseo: Api): Promise<NotificationService> {
    if (disposed) throw new Error("计划插件已停止");
    if (!service) {
      const created = new NotificationService(join(root, "lifecycle.json"), paseo), createdInbox = new NotificationInbox(root, created);
      service = created; inbox = createdInbox;
      starting = (async () => { await created.restore(); await createdInbox.start(); })().catch(async (error: unknown) => {
        // A start that failed is not picked up again half-done. Nothing here rewrites the ledger, so a damaged
        // file stays as it is until it is repaired, and the next call starts over.
        if (service === created) { service = undefined; inbox = undefined; starting = undefined; }
        // Both halves are released on every failure exit; one dispose failing must not skip the other.
        try { await createdInbox.dispose(); } finally { await created.dispose(); }
        throw error;
      });
    }
    await starting;
    return service!;
  }

  const unhooks = [
    server.addHook("agent.open.before", async ({ request }) => {
      if (disposed || !shouldInjectPlanTools(request)) return;
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), PLAN_CHECKLIST_PROMPT],
        tools: [...request.tools, ...createPlanChecklistTools(ensure)],
      };
    }),
    server.addHook("agent.turn.before", async (event, { paseo }) => {
      // A session that was closed releases its file watch; a new turn brings the watch back.
      await (await ensure(paseo)).resume(event.agent.id);
    }),
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      await (await ensure(paseo)).control({ agentId: event.agent.id, action: "refresh" });
    }),
    server.addHook("agent.archive.after", async (event, { paseo }) => {
      // The host does not wait for this hook. Ensure the service even on a cold start so an archived session
      // is retired in the ledger; a failure here is non-fatal and must never surface as an uncaught rejection.
      try {
        await (await ensure(paseo)).archive(event.agent.id);
      } catch (error) {
        console.warn("[plan-checklist] 归档处置失败（非致命）：", error instanceof Error ? error.message : error);
      }
    }),
    server.addHook("agent.close.after", async (event) => {
      service?.stop(event.agent.id);
    }),
  ];

  server.handle(planRpc, async (input, { paseo }) => (await ensure(paseo)).control(input));

  server.handle(planSubscription, (input, { push, signal, paseo }) => {
    // Nothing is returned on purpose: a promise here would close the subscription once it settled.
    void (async () => {
      const ready = await ensure(paseo);
      // Only a session the daemon still holds unarchived is served; `resume` also brings its file watch back.
      if (await ready.resume(input.agentId) !== "gone") ready.subscribe(input.agentId, push, signal);
    })().catch(error => {
      if (!disposed) console.error("[plan-checklist] 订阅计划视图失败：", error instanceof Error ? error.message : error);
    });
  });

  return async () => {
    disposed = true;
    for (const unhook of unhooks) unhook();
    await starting?.catch(() => {});
    // Every shutdown exit releases both halves, even if one dispose rejects.
    try { await inbox?.dispose(); } finally { await service?.dispose(); }
  };
}

export default function contribute(server: PluginServerContext) {
  return createPlanChecklistServer(server);
}
