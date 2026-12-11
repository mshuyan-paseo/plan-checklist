import { mkdir, readFile, rename, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { cardSchema, identitySchema, notificationSchema, type Card, type Notification, type PlanView } from "../shared/contracts";
import { readPlan, watchPlan } from "./files";

/** The daemon API a handler receives. The plugin keeps the first one it is given. */
export type Api = PluginHandlerContext["paseo"];
/** Sends one event to a client that subscribed to a session's plan view. */
export type Push = (event: PlanView) => Promise<void>;

const recordSchema = z.object({
  path: z.string(), createdAt: z.number(), status: z.enum(["active", "completed"]),
  closedAt: z.string().optional(), card: cardSchema,
});
/** `retiredAt` marks a session the daemon said it no longer holds unarchived: its record is kept but not served. */
const agentSchema = z.object({ workspaceId: z.string().nullable(), activePlanId: z.string(), retiredAt: z.string().optional(), plans: z.record(z.string(), recordSchema) });
const ledgerSchema = z.object({ version: z.literal(1), agents: z.record(z.string(), agentSchema) });
type Ledger = z.output<typeof ledgerSchema>;
type Agent = z.output<typeof agentSchema>;
type RecordPlan = z.output<typeof recordSchema>;
type Control = { agentId: string; action: "get" | "refresh" | "close"; planId?: string };
interface Subscriber { push: Push; queue: Promise<void> }
const hiddenView: PlanView = { card: null, plan: null, visible: false };
const key = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
/** The daemon answered and does not hold the session unarchived any more. A lookup that fails never yields this. */
class SessionGoneError extends Error {}
export async function boundedJson(path: string, limit = 16384): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new Error("通知记录格式或大小不正确");
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new Error("通知记录过大");
  return JSON.parse(bytes.toString("utf8"));
}
/** Rename failures Windows reports while antivirus, an indexer or an editor briefly holds the target. */
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Bounded short backoff (ms) between rename retries; the initial attempt plus one per entry. */
const DEFAULT_RENAME_RETRY_DELAYS_MS = [25, 50, 100] as const;
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
/** Options let tests drive both platform branches and keep the backoff short; production uses the defaults. */
export interface AtomicWriteOptions {
  /** Defaults to `process.platform`; only `win32` retries a transient rename. */
  platform?: NodeJS.Platform;
  /** Backoff schedule overriding the default bounded retries. */
  retryDelaysMs?: readonly number[];
}
/**
 * Replaces a file with `text` in one step, so a reader never sees a partial write.
 * A transient Windows rename failure is retried a bounded number of times with short backoff; if the
 * write or the final rename still fails, the temporary file is removed so nothing is left in the user's
 * project directory, and the original error is rethrown. The target is only touched by a successful rename.
 */
export async function atomicText(path: string, text: string, options: AtomicWriteOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const delays = options.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  let committed = false;
  try {
    await writeFile(temporary, text, "utf8");
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, path); committed = true; break; }
      catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        const transient = platform === "win32" && code !== undefined && TRANSIENT_RENAME_CODES.has(code);
        if (!transient || attempt >= delays.length) throw e;
        await delay(delays[attempt]!);
      }
    }
  } finally {
    // Only clean up when the rename never committed; a committed temporary no longer exists under its old name.
    if (!committed) await unlink(temporary).catch(() => {});
  }
}
export async function atomicJson(path: string, value: unknown): Promise<void> {
  await atomicText(path, JSON.stringify(value));
}
export class NotificationService {
  private data?: Ledger;
  private queue: Promise<unknown> = Promise.resolve();
  private watches = new Map<string, { path: string; stop: () => void }>();
  private subscribers = new Map<string, Set<Subscriber>>();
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
    // Reading the ledger starts no file watch: `restore` first finds out which sessions are still held.
  }
  private agent(id: string): Agent | undefined { return Object.hasOwn(this.data!.agents, id) ? this.data!.agents[id] : undefined; }
  private view(id: string): PlanView {
    const a = this.agent(id), p = a?.plans[a.activePlanId];
    const visible = !!p && !p.closedAt && !a!.retiredAt;
    return { card: visible ? p!.card : null, visible, plan: p ? { id: a!.activePlanId, state: p.closedAt ? "closed" : p.status } : null };
  }
  private async save(next: Ledger): Promise<void> { await atomicJson(this.path, next); this.data = next; }
  private watch(id: string): void {
    const a = this.agent(id), p = a?.plans[a.activePlanId];
    const path = p && !p.closedAt && !a!.retiredAt ? p.path : undefined;
    const old = this.watches.get(id);
    if (path === old?.path) return;
    old?.stop(); this.watches.delete(id);
    if (path && !this.disposed) this.watches.set(id, { path, stop: watchPlan(path, () => {
      void this.control({ agentId: id, action: "refresh" }).catch(e => console.error("[plan-checklist] refresh:", String(e)));
    }) });
  }
  private drop(subscriber: Subscriber, agentId: string): void {
    const subscribers = this.subscribers.get(agentId);
    subscribers?.delete(subscriber);
    if (subscribers && !subscribers.size) this.subscribers.delete(agentId);
  }
  /** Queues one event per subscriber, so each subscriber sees changes in ledger order and a slow or failed push never holds up the ledger. */
  private send(subscriber: Subscriber, event: PlanView): void {
    subscriber.queue = subscriber.queue.then(() => subscriber.push(event)).catch(() => undefined);
  }
  /** Tells every subscriber of `agentId` the session's current view. Call it after each ledger change. */
  private emit(agentId: string): void {
    if (this.disposed) return;
    const event = this.view(agentId);
    for (const subscriber of this.subscribers.get(agentId) ?? []) this.send(subscriber, event);
  }
  /**
   * Streams a session's plan view to `push` until `signal` aborts, starting with the current view.
   * Aborting is the only way a subscriber leaves; it never has to be released by name.
   */
  subscribe(agentId: string, push: Push, signal: AbortSignal): void {
    if (this.disposed || signal.aborted) return;
    let subscribers = this.subscribers.get(agentId);
    if (!subscribers) this.subscribers.set(agentId, subscribers = new Set());
    const subscriber: Subscriber = { push, queue: Promise.resolve() };
    subscribers.add(subscriber);
    signal.addEventListener("abort", () => this.drop(subscriber, agentId), { once: true });
    void this.load().then(() => { if (this.subscribers.get(agentId)?.has(subscriber)) this.send(subscriber, this.view(agentId)); })
      .catch(e => console.error("[plan-checklist] subscribe:", String(e)));
  }
  private async projectPath(agentId: string, path: string): Promise<{ path: string; workspaceId: string | null }> {
    const snapshot = await this.api.agents.ref(agentId).refresh();
    if (!snapshot?.agent || snapshot.agent.archivedAt) throw new SessionGoneError("无法通知不存在或已归档的会话");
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
      // Only a session that is still served and still shows this file blocks a takeover: a retired
      // session or a closed/replaced plan no longer displays it, so `reset` may hand the file over.
      // The old record is kept as history; the refusal names the owner and the way out.
      for (const [owner, agent] of Object.entries(this.data!.agents)) {
        if (owner === m.agentId || agent.retiredAt) continue;
        const shown = agent.plans[agent.activePlanId];
        if (shown && !shown.closedAt && key(shown.path) === key(located.path)) {
          throw new Error(`该文件正由会话 ${owner} 展示；请先在那个会话结束这份计划，再在本会话传入 reset: true 重新展示`);
        }
      }
      const active = a?.plans[a.activePlanId];
      if (!known && active && m.createdAt < active.createdAt) throw new Error("旧计划通知已过期");
      const card = await this.card(m.agentId, m.planId, { path: located.path, createdAt: m.createdAt });
      if (m.event === "complete" && (!card.tasks.length || card.tasks.some(t => t.status !== "completed"))) throw new Error("计划仍有未完成阶段，请完成验证并更新计划后再通知完成");
      const next = structuredClone(this.data!);
      if (!Object.hasOwn(next.agents, m.agentId)) next.agents[m.agentId] = { workspaceId: located.workspaceId, activePlanId: m.planId, plans: {} };
      const target = next.agents[m.agentId]!;
      delete target.retiredAt; // A session that registers a plan is being served again.
      target.workspaceId = located.workspaceId;
      target.plans[m.planId] = { ...(known ?? {}), path: located.path, createdAt: m.createdAt, status: m.event === "complete" ? "completed" : "active", card };
      if (!known) target.activePlanId = m.planId;
      await this.save(next); this.watch(m.agentId); this.emit(m.agentId);
      return this.view(m.agentId);
    });
  }
  control(input: Control): Promise<PlanView> {
    return this.serial(async () => {
      const a = this.agent(input.agentId), p = a?.plans[a.activePlanId];
      // A retired session shows no plan until `resume` finds it held by the daemon again.
      if (!a || !p || a.retiredAt) return this.view(input.agentId);
      if (input.action === "close") {
        if (!input.planId || !Object.hasOwn(a.plans, input.planId)) throw new Error("计划标识不存在，请刷新面板");
        if (input.planId !== a.activePlanId || p.closedAt) return this.view(input.agentId);
        // Explicit user completion closes this registered plan, retaining its recorded progress.
        // Source sync and skill completion are independent: neither may prevent the user closing it.
        const next = structuredClone(this.data!);
        next.agents[input.agentId]!.plans[input.planId]!.closedAt ??= new Date().toISOString();
        await this.save(next); this.watch(input.agentId); this.emit(input.agentId);
      } else if (input.action === "refresh" && !p.closedAt) {
        let card: Card;
        try { card = await this.card(input.agentId, a.activePlanId, p); }
        catch (e) {
          // A session the daemon no longer holds is retired, not reported as a sync failure on every refresh.
          if (e instanceof SessionGoneError) { await this.retire(input.agentId); return this.view(input.agentId); }
          card = { ...p.card, warning: `同步失败：${String(e).slice(0, 400)}` };
        }
        // The session is still held, so its file is watched again even if this refresh could not read it.
        this.watch(input.agentId);
        if (JSON.stringify(card) !== JSON.stringify(p.card)) {
          const next = structuredClone(this.data!); next.agents[input.agentId]!.plans[a.activePlanId]!.card = card;
          if (!card.warning && (!card.tasks.length || card.tasks.some(t => t.status !== "completed"))) next.agents[input.agentId]!.plans[a.activePlanId]!.status = "active";
          await this.save(next); this.emit(input.agentId);
        }
      }
      return this.view(input.agentId);
    });
  }
  /** Sessions that currently show a plan, for refreshing their plan and file watch after a restart. */
  list(): Promise<Array<{ agentId: string; workspaceId: string; planId: string; state: "active" | "completed" }>> {
    return this.serial(async () => Object.entries(this.data!.agents).flatMap(([agentId, a]) => a.workspaceId && !a.retiredAt && !a.plans[a.activePlanId]?.closedAt
      ? [{ agentId, workspaceId: a.workspaceId, planId: a.activePlanId, state: a.plans[a.activePlanId]!.status }] : []));
  }
  async restore(): Promise<void> { for (const p of await this.list()) await this.control({ agentId: p.agentId, action: "refresh" }); }
  /** `gone` only when the daemon answered and no longer holds the session unarchived; `unknown` when the lookup failed. */
  private async liveness(id: string): Promise<"live" | "gone" | "unknown"> {
    try { const snapshot = await this.api.agents.ref(id).refresh(); return snapshot?.agent && !snapshot.agent.archivedAt ? "live" : "gone"; }
    catch { return "unknown"; }
  }
  /**
   * Makes sure a session the daemon still holds is watched again, and stops serving one it no longer holds.
   * The start of a turn and a client subscription both call it; a refresh that finds the session gone retires
   * it as well. It is safe to repeat: a live session ends up with exactly one file watch.
   * A session without a ledger record has nothing to restore and is answered without a daemon query;
   * an `unknown` liveness keeps the current state, so a failed lookup never wakes a retired session.
   */
  resume(id: string): Promise<"live" | "gone"> {
    return this.serial(async () => {
      const a = this.agent(id);
      if (!a) return "live";
      const state = await this.liveness(id);
      if (state === "gone") { await this.retire(id); return "gone"; }
      if (state === "live" && a.retiredAt) {
        const next = structuredClone(this.data!); delete next.agents[id]!.retiredAt;
        await this.save(next); this.emit(id);
      }
      this.watch(id);
      return "live";
    });
  }
  /** The daemon no longer holds this session unarchived: stop its watch and drop the stale sync warning, keeping the record. */
  private async retire(id: string): Promise<void> {
    this.stop(id);
    const a = this.agent(id)!;
    if (a.retiredAt && !a.plans[a.activePlanId]?.card.warning) return;
    const next = structuredClone(this.data!), target = next.agents[id]!;
    target.retiredAt ??= new Date().toISOString();
    delete target.plans[target.activePlanId]!.card.warning;
    await this.save(next); this.emit(id);
  }
  /** A closed session is watched again when it next runs a turn or a client opens its plan, through `resume`. */
  stop(id: string): void { this.watches.get(id)?.stop(); this.watches.delete(id); }
  /**
   * An archived session shows no plan: tell its subscribers and stop its watch immediately, then mark it
   * retired in the ledger so another session may take over its plan file. The ledger write goes through the
   * serial queue (which loads the ledger first); a session without a record is left untouched, and a disposed
   * service skips the write. Errors propagate to the caller, which logs them as a non-fatal warning.
   */
  archive(id: string): Promise<void> {
    this.stop(id);
    const subscribers = this.subscribers.get(id);
    this.subscribers.delete(id);
    for (const subscriber of subscribers ?? []) this.send(subscriber, hiddenView);
    if (this.disposed) return Promise.resolve();
    return this.serial(async () => {
      if (this.disposed) return;
      // Reuse `retire` to write `retiredAt` and drop the stale warning; never create a record for an unrelated session.
      if (this.agent(id)) await this.retire(id);
    });
  }
  async dispose(): Promise<void> {
    this.disposed = true; this.subscribers.clear();
    for (const w of this.watches.values()) w.stop(); this.watches.clear();
    await this.queue.catch(() => {});
  }
}
