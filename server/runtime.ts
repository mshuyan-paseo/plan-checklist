import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { resolve, isAbsolute, extname } from "node:path";
import type { Card } from "../shared/contracts";
import { PlanController } from "./controller";
import { StateFile, readPlan, watchPlan } from "./files";
export type Api = PluginHandlerContext["paseo"];
type Handle = ReturnType<Api["agents"]["ref"]>;
interface Connection {
  handle: Handle; cwd: string; nativeVersion: number; recoveryVersion: number; ready: Promise<void>;
  unsubscribe?: ReturnType<Handle["timeline"]["subscribe"]>; watch?: () => void;
}
type Input = { agentId: string; action: "get" | "file" | "auto" | "refresh"; path?: string };
export class PlanRuntime {
  private store: StateFile;
  private controller: PlanController;
  private connections = new Map<string, Connection>();
  private commands = new Map<string, Promise<unknown>>();
  private disposed = false;
  private api?: Api;
  constructor(statePath: string) {
    this.store = new StateFile(statePath);
    this.controller = new PlanController(async (id, card) => {
      if (this.disposed) return;
      await this.store.set(id, card);
      if (this.disposed) return;
      await this.api!.agents.ref(id).timeline.append({
        type: "plugin", id: "execution-plan", kind: "execution-plan", version: 1, data: card,
      });
    });
  }
  private background(work: Promise<unknown>): void {
    void work.catch(error => { if (!this.disposed) console.error("[plan-checklist]", error instanceof Error ? error.message : error); });
  }
  async ensure(id: string, api: Api): Promise<void> {
    if (this.disposed) throw new Error("计划插件已停止。");
    this.api ??= api;
    const existing = this.connections.get(id);
    if (existing) return existing.ready;
    const connection: Connection = { handle: api.agents.ref(id), cwd: "", nativeVersion: 0, recoveryVersion: 0, ready: Promise.resolve() };
    this.connections.set(id, connection);
    const valid = () => !this.disposed && this.connections.get(id) === connection;
    connection.ready = (async () => {
      const saved = await this.store.load();
      if (!valid()) return;
      if (!this.controller.get(id) && saved[id]) this.controller.restore(id, saved[id]!);
      const snapshot = await connection.handle.refresh();
      if (!snapshot?.agent) throw new Error("无法找到此会话。");
      connection.cwd = snapshot.agent.cwd;
      if (!valid()) return;
      if (!snapshot.agent.archivedAt) {
        connection.unsubscribe = connection.handle.timeline.subscribe(message => {
          if (!valid()) return;
          const event = message.event;
          if (event.type === "timeline" && event.item.type === "todo") {
            connection.nativeVersion++;
            this.background(this.controller.native(id, event.item.items));
          } else if (event.type === "replacement" || event.type === "subscription_restored") {
            this.controller.invalidate(id);
            this.background((async () => {
              await this.recover(id, connection, event.type === "replacement" ? event.epoch : undefined);
              if (valid() && this.controller.source(id).kind === "file") await this.controller.refresh(id, readPlan);
            })());
          } else if (event.type === "error") {
            console.error("[plan-checklist] timeline:", event.error);
            this.stop(id);
          }
        });
        await connection.unsubscribe.ready;
      }
      if (!valid()) return;
      await this.recover(id, connection);
      if (!valid()) return;
      if (this.controller.source(id).kind === "file") {
        await this.controller.refresh(id, readPlan);
        if (!snapshot.agent.archivedAt) this.watch(id, connection);
      }
    })().catch(error => {
      if (valid()) this.stop(id);
      throw error;
    });
    return connection.ready;
  }
  private async recover(id: string, connection: Connection, expectedEpoch?: string): Promise<void> {
    const revision = connection.nativeVersion;
    const recovery = ++connection.recoveryVersion;
    let epoch = expectedEpoch;
    let cursor: { epoch: string; seq: number } | undefined;
    const seen = new Set<string>();
    for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
      const page = await connection.handle.timeline.refetch({ direction: cursor ? "before" : "tail", cursor, limit: 200, projection: "canonical" });
      if (this.disposed || this.connections.get(id) !== connection || connection.nativeVersion !== revision || connection.recoveryVersion !== recovery) return;
      if (page.error) throw new Error(page.error);
      if (epoch && epoch !== page.epoch) return;
      epoch ??= page.epoch;
      const latest = [...page.entries].sort((a, b) => b.seqStart - a.seqStart).find(entry => entry.item.type === "todo");
      if (latest?.item.type === "todo") { await this.controller.native(id, latest.item.items); return; }
      if (!page.hasOlder) {
        // A successful full scan distinguishes a reverted/cleared plan from a failed or bounded scan.
        // Do not invent an empty card for conversations that have never had a plan.
        if (this.controller.get(id)) await this.controller.native(id, []);
        return;
      }
      if (!page.startCursor) throw new Error("计划历史分页缺少游标。");
      const key = JSON.stringify(page.startCursor);
      if (seen.has(key)) throw new Error("计划历史分页未前进。");
      seen.add(key); cursor = page.startCursor;
    }
  }
  private watch(id: string, connection: Connection): void {
    connection.watch?.(); connection.watch = undefined;
    const source = this.controller.source(id);
    if (source.kind === "file") {
      connection.watch = watchPlan(source.path, () => {
        if (this.connections.get(id) === connection) this.background(this.controller.refresh(id, readPlan));
      });
    }
  }
  control(input: Input, api: Api): Promise<{ card: Card | null }> {
    const previous = this.commands.get(input.agentId) ?? Promise.resolve();
    const command = previous.catch(() => {}).then(async () => {
      await this.ensure(input.agentId, api);
      if (this.disposed) throw new Error("计划插件已停止。");
      const connection = this.connections.get(input.agentId);
      if (!connection) throw new Error("会话连接已关闭，请重试。");
      if (input.action === "file") {
        const supplied = input.path?.trim().replace(/^(["'])(.*)\1$/, "$2");
        if (!supplied) throw new Error("请输入 Markdown 计划文件路径。");
        const path = isAbsolute(supplied) ? resolve(supplied) : resolve(connection.cwd, supplied);
        if (![".md", ".markdown"].includes(extname(path).toLowerCase())) throw new Error("请选择 .md 或 .markdown 计划文件。");
        const plan = await readPlan(path);
        if (this.disposed || this.connections.get(input.agentId) !== connection) throw new Error("会话连接已关闭，请重试。");
        await this.controller.file(input.agentId, path, plan);
        if (!this.disposed && this.connections.get(input.agentId) === connection) this.watch(input.agentId, connection);
      } else if (input.action === "auto") {
        await this.controller.auto(input.agentId);
        this.watch(input.agentId, connection);
      } else if (input.action === "refresh") {
        if (this.controller.source(input.agentId).kind === "file") await this.controller.refresh(input.agentId, readPlan);
        else await this.recover(input.agentId, connection);
      }
      return { card: this.controller.get(input.agentId) };
    });
    this.commands.set(input.agentId, command);
    void command.finally(() => { if (this.commands.get(input.agentId) === command) this.commands.delete(input.agentId); }).catch(() => {});
    return command;
  }
  stop(id: string): void {
    const connection = this.connections.get(id);
    this.connections.delete(id);
    connection?.unsubscribe?.(); connection?.watch?.();
    this.controller.remove(id);
  }
  dispose(): void {
    this.disposed = true;
    for (const id of this.connections.keys()) this.stop(id);
    this.controller.dispose();
  }
}
