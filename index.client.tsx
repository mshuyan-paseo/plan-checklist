import type { PluginClientContext, PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import { PlanPanel } from "./client/plan-panel";
import { planPill, usePlanView } from "./client/plan-view";

/** The pill above one session's composer. Paseo mounts it for each visible session tab and removes it with the tab. */
function PlanPill({ agentId, openPopover }: PluginComposerPillItemProps) {
  const view = usePlanView(agentId);
  const pill = planPill(view);
  if (!pill) return null;
  return <ComposerPill icon="ListTodo" title={pill.title} label={pill.label}
    onPress={() => openPopover(props => <PlanPanel {...props} seed={view} />)} />;
}

export default function contribute(client: PluginClientContext) {
  const cleanup = [
    client.addComposerPillItem({ id: "execution-plan", title: "执行计划", Component: PlanPill }),
    // Sessions from plugin versions before 0.3 still hold "execution-plan" timeline items, and Paseo
    // shows "Plugin timeline item unavailable" for an item that has no renderer. Keep drawing nothing.
    client.addTimelineRenderer({ kind: "execution-plan", version: 1, schema: z.unknown(), Component: () => null }),
  ];
  return async () => { for (const dispose of cleanup.reverse()) await dispose(); };
}
