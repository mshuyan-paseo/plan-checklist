import { describe, expect, it } from "vitest";
import { parseMarkdownPlan, nativePlan, progress } from "../shared/plan";

describe("Markdown execution plan", () => {
  it("uses planning-with-files phase status and skips instructional examples", () => {
    const p = parseMarkdownPlan("<!-- ### Phase 99: example -->\n# Plan\n### Phase 1: Research\n- [ ] detail\n- **Status:** complete\n### Phase 2: Build\n- **Status:** in_progress\n```md\n### Phase 9: ignored\n```", "p.md");
    expect(p.tasks.map(t => [t.text, t.status])).toEqual([["Phase 1: Research", "completed"], ["detail", "pending"], ["Phase 2: Build", "in_progress"]]);
  });
  it("reads stage status tables without treating decisions as tasks", () => {
    const p = parseMarkdownPlan("# P\n| 阶段 | 状态 | 说明 |\n|---|---|---|\n| 需求 | complete | done |\n| 实现 | in_progress | working |\n| 验证 | pending | later |", "p.md");
    expect(p.tasks.map(t => [t.text, t.status])).toEqual([["需求", "completed"], ["实现", "in_progress"], ["验证", "pending"]]);
  });
  it("reads statuses and nesting and ignores fenced examples", () => {
    const plan = parseMarkdownPlan("# 升级计划\n- [x] 准备\n- [ ] 实现\n  - [X] 子项\n```md\n- [x] 示例\n```\n- [~] 验证", "plan.md");
    expect(plan.title).toBe("升级计划");
    expect(plan.tasks.map(t => [t.text, t.status, t.depth])).toEqual([
      ["准备", "completed", 0], ["实现", "pending", 0],
      ["子项", "completed", 1], ["验证", "in_progress", 0],
    ]);
    expect(progress(plan.tasks)).toEqual({ completed: 2, total: 4 });
  });
  it("shows unchecked Task headings when no checkboxes are present", () => {
    expect(parseMarkdownPlan("# Feature\n### Task 1: Build\ntext\n### Task 2: Test", "x.md").tasks.map(t => t.text)).toEqual(["Task 1: Build", "Task 2: Test"]);
  });
  it("groups checklists by task headings without counting headings twice", () => {
    const p = parseMarkdownPlan("# Plan\n### Task 1: Build\n- [x] compile\n### Task 2: Test\n- [ ] check", "x.md");
    expect(p.tasks.map(t => t.group)).toEqual(["Task 1: Build", "Task 2: Test"]);
    expect(p.tasks).toHaveLength(2);
  });
  it("accepts an empty plan and never retains removed items", () => {
    expect(parseMarkdownPlan("# Empty", "x.md").tasks).toEqual([]);
    expect(parseMarkdownPlan("- [ ] replacement", "x.md").tasks.map(t => t.text)).toEqual(["replacement"]);
  });
  it("preserves duplicate task occurrences with unique identities", () => {
    const tasks = parseMarkdownPlan("- [ ] check\n- [x] check", "x.md").tasks;
    expect(tasks[0]!.id).not.toBe(tasks[1]!.id);
  });
});
describe("native plans", () => {
  it("keeps explicit in-progress status and falls back to completed flag", () => {
    const plan = nativePlan([{ text: "A", completed: false, status: "in_progress" }, { text: "B", completed: true }]);
    expect(plan.tasks.map(t => t.status)).toEqual(["in_progress", "completed"]);
  });
});
