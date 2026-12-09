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
      service = new NotificationService(join(root, "lifecycle.json"), paseo);
      inbox = new NotificationInbox(root, service);
      starting = (async () => {
        await service!.restore();
        await inbox!.start();
      })();
    }
    await starting;
    return service;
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
    server.addHook("agent.turn.before", async (_event, { paseo }) => {
      await ensure(paseo);
    }),
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      await (await ensure(paseo)).control({ agentId: event.agent.id, action: "refresh" });
    }),
    server.addHook("agent.archive.after", async (event) => {
      service?.archive(event.agent.id);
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
      // An archived session keeps its record but shows no plan.
      const archived = await paseo.agents.ref(input.agentId).refresh().then(snapshot => !!snapshot?.agent?.archivedAt, () => false);
      if (!archived) ready.subscribe(input.agentId, push, signal);
    })().catch(error => {
      if (!disposed) console.error("[plan-checklist] 订阅计划视图失败：", error instanceof Error ? error.message : error);
    });
  });

  return async () => {
    disposed = true;
    for (const unhook of unhooks) unhook();
    await starting?.catch(() => {});
    await inbox?.dispose();
    await service?.dispose();
  };
}

export default function contribute(server: PluginServerContext) {
  return createPlanChecklistServer(server);
}
