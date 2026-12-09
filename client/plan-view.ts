import { useState } from "react";
import { useSubscription } from "@getpaseo/plugin/client";
import { planSubscription, type PlanView } from "../shared/contracts";

/**
 * One session's plan view, kept current by the plugin's subscription. It is null until the first
 * event arrives and whenever the subscription is down, so a stale plan is never shown.
 */
export function usePlanView(agentId: string, seed?: PlanView | null): PlanView | null {
  const [view, setView] = useState<PlanView | null>(seed ?? null);
  const { status } = useSubscription(planSubscription, { agentId }, setView);
  return status === "live" ? view : null;
}

/** What the composer pill shows for a session: nothing until a plan is visible. */
export function planPill(view: PlanView | null): { title: string; label: string } | null {
  if (!view?.visible || !view.plan?.id) return null;
  return { title: "执行计划", label: view.plan.state === "completed" ? "计划 · 已完成" : "计划" };
}
