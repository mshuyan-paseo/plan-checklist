import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { Card } from "../shared/contracts";
import { progress } from "../shared/plan";

export function PlanCard({ item, theme, layout, panel = false }: PluginTimelineItemProps<Card> & { panel?: boolean }) {
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const { title, tasks, source, warning } = item.data;
  const colors = theme.colors;
  const { completed, total } = progress(tasks);
  const shown = panel || showAll ? tasks : tasks.slice(0, 10);
  const headingNames = new Set(shown.filter(task => task.depth === 0).map(task => task.text));
  return (
    <View style={{ borderWidth: panel ? 0 : 1, borderColor: colors.border, borderRadius: panel ? 0 : 12, backgroundColor: panel ? "transparent" : colors.surface1, marginVertical: panel ? 0 : 8, overflow: "hidden" }}>
      {!panel && <Pressable accessibilityRole="button" accessibilityLabel={`${title}，已完成 ${completed} 项，共 ${total} 项`} accessibilityState={{ expanded }} onPress={() => setExpanded(!expanded)}
        style={{ flexDirection: "row", alignItems: "center", padding: layout.compact ? 12 : 16, gap: 10 }}>
        <Text style={{ color: total > 0 && completed === total ? colors.statusSuccess : colors.accent, fontSize: 19 }}>☑</Text>
        <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: 15, fontWeight: "600", flex: 1 }}>{title}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{completed}/{total}</Text>
        <Text style={{ color: colors.foregroundMuted }}>{expanded ? "⌃" : "⌄"}</Text>
      </Pressable>}
      {(panel || expanded) && <View style={{ paddingHorizontal: panel ? 0 : layout.compact ? 12 : 16, paddingBottom: panel ? 2 : 14, gap: panel ? 12 : 9 }}>
        <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: total || 1, now: completed }} style={{ height: 3, borderRadius: 2, backgroundColor: colors.surface2, marginBottom: 5 }}>
          <View style={{ height: 3, width: `${total ? completed / total * 100 : 0}%`, backgroundColor: colors.statusSuccess, borderRadius: 2 }} />
        </View>
        {shown.map((task, index) => {
          const done = task.status === "completed";
          const active = task.status === "in_progress";
          return <View key={`${task.id}:${index}`} style={{ gap: 7 }}>
            {task.group && !headingNames.has(task.group) && task.group !== shown[index - 1]?.group && <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "600", marginTop: index ? 6 : 0 }}>{task.group}</Text>}
            <View accessible accessibilityRole="checkbox" accessibilityState={{ checked: done, disabled: true }} accessibilityLabel={`${task.text}，${done ? "已完成" : active ? "进行中" : "待办"}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 9, marginLeft: Math.min(task.depth, 5) * 14 }}>
              <View style={{ width: 17, height: 17, borderWidth: 1, borderRadius: 4, borderColor: done ? colors.statusSuccess : active ? colors.accent : colors.border, alignItems: "center", justifyContent: "center", marginTop: 2 }}>
                <Text style={{ color: done ? colors.statusSuccess : colors.accent, fontSize: 12, lineHeight: 14 }}>{done ? "✓" : active ? "·" : ""}</Text>
              </View>
              <Text style={{ flex: 1, color: done ? colors.foregroundMuted : colors.foreground, fontSize: 14, lineHeight: 21, textDecorationLine: done ? "line-through" : "none" }}>{task.text}</Text>
              {active && <Text style={{ color: colors.accent, fontSize: 11, lineHeight: 21 }}>进行中</Text>}
            </View>
          </View>;
        })}
        {!total && <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>等待计划任务</Text>}
        {!panel && tasks.length > 10 && <Pressable accessibilityRole="button" onPress={() => setShowAll(!showAll)} style={{ paddingVertical: 6 }}><Text style={{ color: colors.accent, fontSize: 13 }}>{showAll ? "收起部分任务" : `展开全部 ${total} 项`}</Text></Pressable>}
        <Text selectable numberOfLines={panel ? 1 : undefined} ellipsizeMode="middle" accessibilityLabel={source.kind === "file" ? `计划文件：${source.path}` : "智能体计划"} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16, marginTop: 5 }}>{source.kind === "file" ? `计划文件 · ${source.path}` : "智能体计划 · 自动同步"}</Text>
        {warning && <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontSize: 12, lineHeight: 18 }}>{warning}</Text>}
      </View>}
    </View>
  );
}
