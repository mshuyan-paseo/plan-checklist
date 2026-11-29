import { mkdir, readFile, rename, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { cardSchema, identitySchema, notificationSchema, type Card, type Notification, type PlanView } from "../shared/contracts";
import { readPlan, watchPlan } from "./files";
import type { Api } from "./runtime";

const recordSchema = z.object({
  path: z.string(), createdAt: z.number(), status: z.enum(["active", "completed"]),
  closedAt: z.string().optional(), card: cardSchema,
});
const agentSchema = z.object({ workspaceId: z.string().nullable(), activePlanId: z.string(), plans: z.record(z.string(), recordSchema) });
const ledgerSchema = z.object({ version: z.literal(1), agents: z.record(z.string(), agentSchema) });
type Ledger = z.output<typeof ledgerSchema>;
type Agent = z.output<typeof agentSchema>;
type RecordPlan = z.output<typeof recordSchema>;
type Control = { agentId: string; action: "get" | "refresh" | "close"; planId?: string };
const key = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
export async function boundedJson(path: string, limit = 16384): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new Error("通知记录格式或大小不正确");
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new Error("通知记录过大");
  return JSON.parse(bytes.toString("utf8"));
}
export async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), "utf8");
  await rename(temporary, path);
}
export class NotificationService {
  private data?: Ledger;
  private queue: Promise<unknown> = Promise.resolve();
  private watches = new Map<string, { path: string; stop: () => void }>();
  private disposed = false;
  constructor(private path: string, private api: Api) {}
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(async () => {
      if (this.disposed) throw new Error("计划插件已停止");
      await this.load(); return work();
    });
    this.queue = next; return next;
  }
  private async load(): Promise<void> {
    if (this.data) return;
    try { this.data = ledgerSchema.parse(await boundedJson(this.path, 16 * 1024 * 1024)); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`计划通知记录无法读取，已保留原文件：${String(e)}`);
      this.data = { version: 1, agents: {} };
    }
    for (const id of Object.keys(this.data.agents)) this.watch(id);
  }
  private agent(id: string): Agent | undefined { return Object.hasOwn(this.data!.agents, id) ? this.data!.agents[id] : undefined; }
  private view(id: string): PlanView {
    const a = this.agent(id), p = a?.plans[a.activePlanId];
    const visible = !!p && !p.closedAt;
    return { card: visible ? p!.card : null, visible, plan: p ? { id: a!.activePlanId, state: p.closedAt ? "closed" : p.status } : null };
  }
  private async save(next: Ledger): Promise<void> { await atomicJson(this.path, next); this.data = next; }
  private watch(id: string): void {
    const a = this.agent(id), p = a?.plans[a.activePlanId];
    const path = p && !p.closedAt ? p.path : undefined;
    const old = this.watches.get(id);
    if (path === old?.path) return;
    old?.stop(); this.watches.delete(id);
    if (path && !this.disposed) this.watches.set(id, { path, stop: watchPlan(path, () => {
      void this.control({ agentId: id, action: "refresh" }).catch(e => console.error("[plan-checklist] refresh:", String(e)));
    }) });
  }
  private async projectPath(agentId: string, path: string): Promise<{ path: string; workspaceId: string | null }> {
    const snapshot = await this.api.agents.ref(agentId).refresh();
    if (!snapshot?.agent || snapshot.agent.archivedAt) throw new Error("无法通知不存在或已归档的会话");
    const cwd = await realpath(snapshot.agent.cwd);
    if (!isAbsolute(path)) throw new Error("计划通知需要项目内的绝对路径");
    const actual = await realpath(path), diff = relative(cwd, actual);
    if (!diff || diff === ".." || diff.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(diff)) throw new Error("计划文件必须位于当前会话项目内");
    if (![".md", ".markdown"].includes(extname(actual).toLowerCase())) throw new Error("请选择 Markdown 计划文件");
    return { path: actual, workspaceId: snapshot.agent.workspaceId ?? null };
  }
  private async identity(agentId: string, planId: string, path: string, createdAt: number): Promise<void> {
    const meta = identitySchema.parse(await boundedJson(`${path}.paseo-plan.json`));
    if (meta.agentId !== agentId || meta.planId !== planId || key(meta.path) !== key(path) || meta.createdAt !== createdAt) throw new Error("计划归属已改变，等待对应的新计划通知");
  }
  private async card(id: string, planId: string, p: Pick<RecordPlan, "path" | "createdAt">): Promise<Card> {
    const actual = await this.projectPath(id, p.path);
    if (key(actual.path) !== key(p.path)) throw new Error("计划路径归属已改变");
    await this.identity(id, planId, p.path, p.createdAt);
    const plan = await readPlan(p.path);
    await this.identity(id, planId, p.path, p.createdAt);
    return { ...plan, source: { kind: "file", path: p.path } };
  }
  notify(input: Notification | unknown): Promise<PlanView> {
    return this.serial(async () => {
      const m = notificationSchema.parse(input), a = this.agent(m.agentId), known = a?.plans[m.planId];
      if (known) {
        if (key(known.path) !== key(m.path) || known.createdAt !== m.createdAt) throw new Error("计划归属与已登记记录不符");
        if (m.event === "start" || known.closedAt || known.status === "completed") return this.view(m.agentId);
      } else if (m.event !== "start") throw new Error("请先通知计划开始");
      const located = await this.projectPath(m.agentId, m.path);
      await this.identity(m.agentId, m.planId, located.path, m.createdAt);
      for (const [owner, agent] of Object.entries(this.data!.agents)) {
        if (owner !== m.agentId && Object.values(agent.plans).some(p => key(p.path) === key(located.path))) throw new Error("该文件已归属另一个会话");
      }
      const active = a?.plans[a.activePlanId];
      if (!known && active && m.createdAt < active.createdAt) throw new Error("旧计划通知已过期");
      const card = await this.card(m.agentId, m.planId, { path: located.path, createdAt: m.createdAt });
      if (m.event === "complete" && (!card.tasks.length || card.tasks.some(t => t.status !== "completed"))) throw new Error("计划仍有未完成阶段，请完成验证并更新计划后再通知完成");
      const next = structuredClone(this.data!);
      if (!Object.hasOwn(next.agents, m.agentId)) next.agents[m.agentId] = { workspaceId: located.workspaceId, activePlanId: m.planId, plans: {} };
      const target = next.agents[m.agentId]!;
      target.workspaceId = located.workspaceId;
      target.plans[m.planId] = { ...(known ?? {}), path: located.path, createdAt: m.createdAt, status: m.event === "complete" ? "completed" : "active", card };
      if (!known) target.activePlanId = m.planId;
      await this.save(next); this.watch(m.agentId);
      return this.view(m.agentId);
    });
  }
  control(input: Control): Promise<PlanView> {
    return this.serial(async () => {
      const a = this.agent(input.agentId), p = a?.plans[a.activePlanId];
      if (!a || !p) return this.view(input.agentId);
      if (input.action === "close") {
        if (!input.planId || !Object.hasOwn(a.plans, input.planId)) throw new Error("计划标识不存在，请刷新面板");
        if (input.planId !== a.activePlanId || p.closedAt) return this.view(input.agentId);
        // Explicit user completion closes this registered plan, retaining its recorded progress.
        // Source sync and skill completion are independent: neither may prevent the user closing it.
        const next = structuredClone(this.data!);
        next.agents[input.agentId]!.plans[input.planId]!.closedAt ??= new Date().toISOString();
        await this.save(next); this.watch(input.agentId);
      } else if (input.action === "refresh" && !p.closedAt) {
        let card: Card;
        try { card = await this.card(input.agentId, a.activePlanId, p); }
        catch (e) { card = { ...p.card, warning: `同步失败：${String(e).slice(0, 400)}` }; }
        if (JSON.stringify(card) !== JSON.stringify(p.card)) {
          const next = structuredClone(this.data!); next.agents[input.agentId]!.plans[a.activePlanId]!.card = card;
          if (!card.warning && (!card.tasks.length || card.tasks.some(t => t.status !== "completed"))) next.agents[input.agentId]!.plans[a.activePlanId]!.status = "active";
          await this.save(next);
        }
      }
      return this.view(input.agentId);
    });
  }
  list(): Promise<Array<{ agentId: string; workspaceId: string; planId: string; state: "active" | "completed" }>> {
    return this.serial(async () => Object.entries(this.data!.agents).flatMap(([agentId, a]) => a.workspaceId && !a.plans[a.activePlanId]?.closedAt
      ? [{ agentId, workspaceId: a.workspaceId, planId: a.activePlanId, state: a.plans[a.activePlanId]!.status }] : []));
  }
  async restore(): Promise<void> { for (const p of await this.list()) await this.control({ agentId: p.agentId, action: "refresh" }); }
  stop(id: string): void { this.watches.get(id)?.stop(); this.watches.delete(id); }
  async dispose(): Promise<void> { this.disposed = true; for (const w of this.watches.values()) w.stop(); this.watches.clear(); await this.queue.catch(() => {}); }
}
