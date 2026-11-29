import type { PluginClientContext, PluginButtonRegistration } from "@getpaseo/plugin/client";
import { visiblePlansRpc, cardSchema } from "./shared/contracts";
import { SourcePicker } from "./client/source-picker";

export default function contribute(client: PluginClientContext) {
  const abort = new AbortController();
  const pills = new Map<string, { workspaceId: string; state: string; registration: PluginButtonRegistration }>();
  const agents = new Map<string, { id: string; workspaceId?: string | null; archivedAt?: string | null }>();
  const cleanup: Array<() => void | Promise<void>> = [];
  let disposed = false;
  let visible = new Map<string, { agentId: string; workspaceId: string; planId: string; state: "active" | "completed" }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function sync() {
    if (disposed) return;
    for (const [id, old] of pills) {
      const entry = visible.get(id), agent = agents.get(id);
      if (!entry || !agent || agent.archivedAt || agent.workspaceId !== old.workspaceId) { old.registration.remove(); pills.delete(id); }
      else if (old.state !== entry.state) {
        old.registration.update({ label: entry.state === "completed" ? "计划 · 已完成" : "计划" });
        old.state = entry.state;
      }
    }
    for (const [id, entry] of visible) {
      const agent = agents.get(id);
      if (!agent?.workspaceId || agent.archivedAt || pills.has(id)) continue;
      pills.set(id, { workspaceId: agent.workspaceId, state: entry.state, registration: client.addComposerPill({
        id: "execution-plan", workspaceId: agent.workspaceId, agentId: id,
        button: { title: "执行计划", label: entry.state === "completed" ? "计划 · 已完成" : "计划", icon: "ListTodo", behavior: { kind: "popover", Content: SourcePicker } },
      }) });
    }
  }
  async function poll() {
    try {
      const result = await client.rpc(visiblePlansRpc, {});
      if (disposed) return;
      visible = new Map(result.plans.map(p => [p.agentId, p])); sync();
    } catch (e) { if (!disposed) console.error("[plan-checklist] visibility:", e); }
    finally { if (!disposed) timer = setTimeout(() => void poll(), 1000); }
  }
  cleanup.push(client.addTimelineRenderer({ kind: "execution-plan", version: 1, schema: cardSchema, Component: () => null }));
  void poll();
  void (async () => {
    const first = await client.paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 100 }, subscribe: {}, signal: abort.signal });
    if (disposed) { await first.subscription.release(); return; }
    cleanup.push(() => first.subscription.release());
    const upsert = (agent: { id: string; workspaceId?: string | null; archivedAt?: string | null }) => { agents.set(agent.id, agent); };
    cleanup.push(first.subscription.subscribe({
      snapshot: ({ entries }) => { agents.clear(); for (const { agent } of entries) upsert(agent); sync(); },
      update: message => {
        if (message.type !== "agent_update") return;
        const update = message.payload;
        if (update.kind === "upsert") upsert(update.agent); else agents.delete(update.agentId);
        sync();
      },
    }));
    for (const { agent } of first.entries) upsert(agent); sync();
    let cursor = first.pageInfo.nextCursor;
    const seen = new Set<string>();
    while (cursor && !disposed) {
      if (seen.has(cursor)) break; seen.add(cursor);
      const page = await client.paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 100, cursor }, signal: abort.signal });
      for (const { agent } of page.entries) upsert(agent); sync(); cursor = page.pageInfo.nextCursor;
    }
  })().catch(e => { if (!disposed) console.error("[plan-checklist] sessions:", e); });
  return async () => {
    disposed = true; abort.abort(); clearTimeout(timer);
    for (const p of pills.values()) p.registration.remove(); pills.clear();
    for (const remove of cleanup.reverse()) await remove();
  };
}
