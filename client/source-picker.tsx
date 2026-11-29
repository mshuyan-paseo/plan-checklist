import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useRpc, type PluginButtonContentProps } from "@getpaseo/plugin/client";
import { planRpc, type PlanView } from "../shared/contracts";
import { PlanCard } from "./card";
import { progress } from "../shared/plan";

export function SourcePicker(props: PluginButtonContentProps) {
  const call = useRpc(planRpc), agentId = props.context === "agent" ? props.agentId : "";
  const [view, setView] = useState<PlanView | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const revision = useRef(0), operating = useRef(false), mounted = useRef(false);
  const c = props.theme.colors;
  const compact = props.layout.compact;
  const count = progress(view?.card?.tasks ?? []);
  const canComplete = !!view?.visible && !!view.plan?.id;
  useEffect(() => {
    let alive = true, timer: ReturnType<typeof setTimeout> | undefined;
    mounted.current = true; revision.current++; operating.current = false; setView(null); setError(""); setBusy(false);
    async function poll() {
      const current = revision.current;
      try {
        if (operating.current) return;
        const result = await call({ agentId, action: "get" });
        if (!alive || current !== revision.current) return;
        setView(result); setError("");
      } catch (e) { if (alive && current === revision.current) setError(e instanceof Error ? e.message : String(e)); }
      finally { if (alive) timer = setTimeout(() => void poll(), 800); }
    }
    void poll();
    return () => { alive = false; mounted.current = false; revision.current++; clearTimeout(timer); };
  }, [agentId, call]);
  async function execute(action: "refresh" | "close") {
    if (operating.current) return;
    const planId = view?.plan?.id;
    if (action === "close" && !planId) return;
    operating.current = true; const current = ++revision.current; setBusy(true); setError("");
    try {
      const result = await call({ agentId, action, ...(action === "close" ? { planId } : {}) });
      if (!mounted.current || current !== revision.current) return;
      setView(result);
      if (action === "close" && !result.visible) props.close();
    } catch (e) { if (mounted.current && current === revision.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (mounted.current && current === revision.current) { operating.current = false; setBusy(false); } }
  }
  return <View testID="execution-plan-panel" style={{ paddingHorizontal: compact ? 4 : 10, paddingTop: compact ? 0 : 4, paddingBottom: 4, gap: 6, width: compact ? "100%" : 420, maxWidth: "100%", backgroundColor: c.surface0 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View style={{ flex: 1, gap: 3 }}>
        {!compact && <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 15, fontWeight: "600" }}>{view?.card?.title || "执行计划"}</Text>}
        {!!view?.card && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>已完成 {count.completed} / {count.total}{view.plan?.state === "completed" ? " · 全部完成" : ""}</Text>}
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel="刷新计划" disabled={busy} onPress={() => void execute("refresh")} style={{ minWidth: 36, minHeight: 36, alignItems: "center", justifyContent: "center" }}><Text style={{ color: c.accent, fontSize: 20 }}>↻</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="关闭计划面板" onPress={props.close} style={{ minWidth: 36, minHeight: 36, alignItems: "center", justifyContent: "center" }}><Text style={{ color: c.foregroundMuted, fontSize: 20 }}>×</Text></Pressable>
    </View>
    <ScrollView style={{ maxHeight: compact ? 380 : 300 }} contentContainerStyle={{ paddingBottom: 4 }}>
      {view?.card ? <PlanCard {...props} agentId={agentId} timestamp={new Date()} item={{ type: "plugin", kind: "execution-plan", version: 1, data: view.card }} panel />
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
