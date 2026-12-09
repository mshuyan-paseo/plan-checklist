import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { planRpc, type PlanView } from "../shared/contracts";
import { PlanCard } from "./card";
import { usePlanView } from "./plan-view";
import { progress } from "../shared/plan";

/**
 * The plan of one session, opened from its composer pill. `seed` is the view the pill already holds,
 * so the panel shows the plan at once while its own subscription connects.
 */
export function PlanPanel({ agentId, theme, layout, close, seed }: PluginComposerPillPopoverProps & { seed?: PlanView | null }) {
  const call = useRpc(planRpc);
  const view = usePlanView(agentId, seed);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const operating = useRef(false);
  const c = theme.colors;
  const compact = layout.compact;
  const count = progress(view?.card?.tasks ?? []);
  const canComplete = !!view?.visible && !!view.plan?.id;
  async function execute(action: "refresh" | "close") {
    if (operating.current) return;
    const planId = view?.plan?.id;
    if (action === "close" && !planId) return;
    operating.current = true; setBusy(true); setError("");
    try {
      const result = await call({ agentId, action, ...(action === "close" ? { planId } : {}) });
      if (action === "close" && !result.visible) close();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { operating.current = false; setBusy(false); }
  }
  return <View testID="execution-plan-panel" style={{ paddingHorizontal: compact ? 4 : 10, paddingTop: compact ? 0 : 4, paddingBottom: 4, gap: 6, width: compact ? "100%" : 420, maxWidth: "100%", backgroundColor: c.surface0 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View style={{ flex: 1, gap: 3 }}>
        {!compact && <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 15, fontWeight: "600" }}>{view?.card?.title || "执行计划"}</Text>}
        {!!view?.card && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>已完成 {count.completed} / {count.total}{view.plan?.state === "completed" ? " · 全部完成" : ""}</Text>}
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel="刷新计划" disabled={busy} onPress={() => void execute("refresh")} style={{ minWidth: 36, minHeight: 36, alignItems: "center", justifyContent: "center" }}><Text style={{ color: c.accent, fontSize: 20 }}>↻</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="关闭计划面板" onPress={close} style={{ minWidth: 36, minHeight: 36, alignItems: "center", justifyContent: "center" }}><Text style={{ color: c.foregroundMuted, fontSize: 20 }}>×</Text></Pressable>
    </View>
    <ScrollView style={{ maxHeight: compact ? 380 : 300 }} contentContainerStyle={{ paddingBottom: 4 }}>
      {view?.card ? <PlanCard card={view.card} theme={theme} />
        : <Text style={{ color: c.foregroundMuted, fontSize: 13, paddingVertical: 18 }}>{!view ? "正在读取计划…" : view.plan?.state === "closed" ? "本次计划已结束。" : "等待技能通知新的计划。"}</Text>}
    </ScrollView>
    <Pressable accessibilityRole="button" accessibilityLabel="完成" accessibilityHint="结束本次计划并收起胶囊，保留清单原有勾选状态" accessibilityState={{ disabled: busy || !canComplete }} disabled={busy || !canComplete}
      onPress={() => void execute("close")} style={{ minHeight: 44, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 7, backgroundColor: c.surface2, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7, opacity: busy || !canComplete ? 0.6 : 1 }}>
      <Text style={{ color: c.statusSuccess, borderColor: c.statusSuccess, borderWidth: 1, borderRadius: 10, width: 19, height: 19, textAlign: "center", fontSize: 12 }}>✓</Text>
      <Text style={{ color: c.foreground, fontSize: 13 }}>完成</Text>
    </Pressable>
    {!!error && <Text accessibilityRole="alert" style={{ color: c.statusWarning, fontSize: 12 }}>{error}</Text>}
  </View>;
}
