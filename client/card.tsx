import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Card } from "../shared/contracts";
import { progress } from "../shared/plan";

/** The plan's steps as the panel lists them: every step, scrolled inside the panel. */
export function PlanCard({ card, theme }: { card: Card; theme: PluginTheme }) {
  const { title, tasks, source, warning } = card;
  const colors = theme.colors;
  const { completed, total } = progress(tasks);
  const headingNames = new Set(tasks.filter(task => task.depth === 0).map(task => task.text));
  return (
    <View style={{ gap: 12, paddingBottom: 2 }}>
      <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: total || 1, now: completed }} style={{ height: 3, borderRadius: 2, backgroundColor: colors.surface2, marginBottom: 5 }}>
        <View style={{ height: 3, width: `${total ? completed / total * 100 : 0}%`, backgroundColor: colors.statusSuccess, borderRadius: 2 }} />
      </View>
      {tasks.map((task, index) => {
        const done = task.status === "completed";
        const active = task.status === "in_progress";
        return <View key={`${task.id}:${index}`} style={{ gap: 7 }}>
          {task.group && !headingNames.has(task.group) && task.group !== tasks[index - 1]?.group && <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "600", marginTop: index ? 6 : 0 }}>{task.group}</Text>}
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
      <Text selectable numberOfLines={1} ellipsizeMode="middle" accessibilityLabel={`计划文件：${source.path}`} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16, marginTop: 5 }}>计划文件 · {source.path}</Text>
      {warning && <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontSize: 12, lineHeight: 18 }}>{warning}</Text>}
    </View>
  );
}
