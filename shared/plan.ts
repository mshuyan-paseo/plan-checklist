export type Status = "pending" | "in_progress" | "completed";
export interface Task { id: string; text: string; status: Status; depth: number; group?: string }
export interface Plan { title: string; tasks: Task[] }
export interface NativeTask { id?: string; text: string; completed: boolean; status?: Status }
function parseStatus(value: string): Status | undefined {
  const text = value.replace(/[*`]/g, "").trim().toLowerCase();
  if (/^(?:complete(?:d)?|done|已完成|完成)(?:$|[\s（(])/.test(text) || text.startsWith("✅")) return "completed";
  if (/^(?:in_progress|in progress|进行中|执行中)(?:$|[\s（(])/.test(text) || text.startsWith("🔄")) return "in_progress";
  if (/^(?:pending|not_started|not started|待办|待执行|未开始)(?:$|[\s（(])/.test(text) || text.startsWith("⬜")) return "pending";
  return undefined;
}
export function parseMarkdownPlan(text: string, path: string): Plan {
  text = text.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, ""));
  let title = path.split(/[\\/]/).pop() || "执行计划";
  let titled = false;
  let fence: { char: string; size: number } | undefined;
  let group: string | undefined;
  const tasks: Task[] = [];
  const headings: Task[] = [];
  const indents: number[] = [];
  const phases: Task[] = [], tableTasks: Task[] = [];
  let phase: Task | undefined, phaseStatuses = false;
  let columns: { name: number; status: number } | undefined;
  for (const [lineIndex, line] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    const fenced = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenced) {
      const marker = fenced[1]!;
      if (!fence) fence = { char: marker[0]!, size: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.size && !fenced[2]!.trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const cells = line.trim().startsWith("|") ? line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim()) : undefined;
    if (cells) {
      const statusColumn = cells.findIndex(cell => /^(?:状态|status)$/i.test(cell));
      if (statusColumn >= 0) columns = { status: statusColumn, name: cells.findIndex(cell => /^(?:阶段|步骤|任务|phase|step|task)$/i.test(cell)) };
      else if (columns && columns.name >= 0) {
        const status = parseStatus(cells[columns.status] ?? "");
        if (status && cells[columns.name]) tableTasks.push({ id: `t:${lineIndex}`, text: cells[columns.name]!, status, depth: 0 });
      }
    } else columns = undefined;
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
    if (heading) {
      const label = heading[2]!;
      if (!titled && heading[1]!.length === 1) { title = label; titled = true; }
      if (/^(?:Phase\s+\d+|阶段\s*\d+)/i.test(label)) {
        phase = { id: `p:${lineIndex}`, text: label, status: "pending", depth: 0 };
        phases.push(phase);
      } else phase = undefined;
      if (/^(?:Task\s+\d+|任务\s*\d+)/i.test(label)) {
        group = label;
        headings.push({ id: `h:${lineIndex}`, text: label, status: "pending", depth: 0 });
      } else if (heading[1]!.length <= 2) group = undefined;
      indents.length = 0;
      continue;
    }
    const phaseState = line.match(/(?:Status|状态)\s*[:：](?:\*\*)?\s*(.+)$/i);
    if (phase && phaseState) {
      const status = parseStatus(phaseState[1]!);
      if (status) { phase.status = status; phaseStatuses = true; }
    }
    const check = line.match(/^(\s*)(?:[-+*]|\d+[.)])\s+\[([ xX~>])\]\s+(.+?)\s*$/);
    if (!check) continue;
    const indent = check[1]!.replace(/\t/g, "    ").length;
    while (indents.length && indents[indents.length - 1]! >= indent) indents.pop();
    const depth = indents.length;
    indents.push(indent);
    const mark = check[2]!.toLowerCase();
    tasks.push({
      id: `l:${lineIndex}`, text: check[3]!,
      status: mark === "x" ? "completed" : mark === "~" || mark === ">" ? "in_progress" : "pending",
      depth, ...(phase || group ? { group: phase?.text ?? group } : {}),
    });
  }
  // A Task chapter without steps must remain visible even when other chapters have checklists.
  for (const heading of headings) {
    if (!tasks.some(task => task.group === heading.text)) tasks.push(heading);
  }
  tasks.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
  if (phaseStatuses || tableTasks.length) {
    const phaseNames = new Set(phases.map(p => p.text));
    const combined = [...(phaseStatuses ? phases : tableTasks), ...tasks.map(task => task.group && phaseNames.has(task.group) ? { ...task, depth: task.depth + 1 } : task)];
    combined.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
    return { title, tasks: combined };
  }
  return { title, tasks };
}
export function nativePlan(items: NativeTask[]): Plan {
  return {
    title: "执行计划",
    tasks: items.map((item, index) => ({
      id: item.id ?? `native:${index}`, text: item.text,
      status: item.status ?? (item.completed ? "completed" : "pending"), depth: 0,
    })),
  };
}
export function progress(tasks: Task[]) {
  return { completed: tasks.filter(task => task.status === "completed").length, total: tasks.length };
}
