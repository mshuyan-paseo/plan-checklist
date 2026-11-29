import type { Card, Source } from "../shared/contracts";
import { nativePlan, type NativeTask, type Plan } from "../shared/plan";
interface State {
  source: Source; card: Card | null; native: Plan | null; revision: number;
  sent?: string; publishVersion: number; queue: Promise<void>;
}
export class PlanController {
  private states = new Map<string, State>();
  private disposed = false;
  constructor(private publish: (agentId: string, card: Card) => Promise<void>) {}
  private state(id: string): State {
    let state = this.states.get(id);
    if (!state) {
      state = { source: { kind: "native" }, card: null, native: null, revision: 0, publishVersion: 0, queue: Promise.resolve() };
      this.states.set(id, state);
    }
    return state;
  }
  get(id: string): Card | null { return this.states.get(id)?.card ?? null; }
  source(id: string): Source { return this.states.get(id)?.source ?? { kind: "native" }; }
  invalidate(id: string): void {
    const state = this.states.get(id);
    if (state) { state.publishVersion++; state.sent = undefined; }
  }
  restore(id: string, card: Card): void {
    const state = this.state(id);
    state.source = card.source; state.card = card;
    if (card.source.kind === "native") state.native = card;
  }
  private commit(id: string, state: State, card: Card): Promise<void> {
    if (this.disposed) return Promise.resolve();
    // The host caps plugin payloads at 64 KiB. Reject whole snapshots, never silently truncate tasks.
    if (Buffer.byteLength(JSON.stringify(card), "utf8") > 60 * 1024) return Promise.reject(new Error("计划过大，聊天卡片最多支持 60 KiB，请拆分计划。"));
    state.card = card;
    const signature = JSON.stringify(card);
    const version = state.publishVersion;
    const queued = state.queue.catch(() => {}).then(async () => {
      if (this.disposed || this.states.get(id) !== state || state.card !== card || state.publishVersion !== version || state.sent === signature) return;
      await this.publish(id, card);
      if (state.publishVersion === version) state.sent = signature;
    });
    state.queue = queued;
    return queued;
  }
  async native(id: string, tasks: NativeTask[]): Promise<void> {
    if (this.disposed) return;
    const state = this.state(id);
    state.native = nativePlan(tasks);
    if (state.source.kind === "native") await this.commit(id, state, { ...state.native, source: state.source });
  }
  async file(id: string, path: string, plan: Plan): Promise<void> {
    if (this.disposed) return;
    const state = this.state(id);
    state.revision++;
    state.source = { kind: "file", path };
    await this.commit(id, state, { ...plan, source: state.source });
  }
  async auto(id: string): Promise<void> {
    if (this.disposed) return;
    const state = this.state(id);
    state.revision++;
    state.source = { kind: "native" };
    await this.commit(id, state, { ...(state.native ?? { title: "执行计划", tasks: [] }), source: state.source });
  }
  async refresh(id: string, read: (path: string) => Promise<Plan>): Promise<void> {
    const state = this.states.get(id);
    if (!state || state.source.kind !== "file" || this.disposed) return;
    const source = state.source;
    const revision = ++state.revision;
    const valid = () => !this.disposed && this.states.get(id) === state && state.revision === revision;
    let card: Card;
    try {
      const plan = await read(source.path);
      card = { ...plan, source };
      if (Buffer.byteLength(JSON.stringify(card), "utf8") > 60 * 1024) throw new Error("计划过大，请拆分计划。");
    } catch (error) {
      card = { ...(state.card ?? { title: "执行计划", tasks: [], source }), warning: `同步失败：${error instanceof Error ? error.message : String(error)}` };
    }
    if (valid()) await this.commit(id, state, card);
  }
  remove(id: string): void { this.states.delete(id); }
  dispose(): void { this.disposed = true; this.states.clear(); }
}
