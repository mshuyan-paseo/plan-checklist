import { randomUUID } from "node:crypto";
import { readFile, realpath, unlink } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { defineAgentTool, type AgentToolDefinition, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { identitySchema, type PlanView } from "../shared/contracts";
import { atomicJson, atomicText, type Api, type NotificationService } from "./notifications";

export const PLAN_CHECKLIST_PROMPT = [
  "【执行计划面板工具规范】",
  "当你在项目内创建带有真实复选框步骤（`- [ ]` / `- [~]` / `- [x]`）的 Markdown 计划文件并准备展示给用户跟踪进度时：",
  "1. 首次创建或重开独立计划文件后，调用 `plan_checklist_start`（传入项目内 `.md`/`.markdown` 路径；仅在同一文件要作为全新计划重新显示时传 `reset: true`）。",
  "2. 仅更新步骤进度或勾选完成时，直接编辑该计划文件即可，无需重复调用；插件会自动监听并同步到计划面板。",
  "3. 全部步骤已验证勾选完成后，调用 `plan_checklist_complete` 将面板状态置为已完成。",
  "4. 不要替尚未核验的步骤伪造勾选；未调用工具前不会自动猜文件展示计划面板。",
].join("\n");

export interface PlanToolInjectionRequest {
  background: boolean;
  purpose: string;
  labels?: Readonly<Record<string, unknown>> | null;
}

export function shouldInjectPlanTools(request: PlanToolInjectionRequest): boolean {
  if (request.background || request.purpose !== "interactive") return false;
  const parentLabel = request.labels?.["paseo.parent-agent-id"];
  return !(typeof parentLabel === "string" && parentLabel.trim().length > 0);
}

export function resolveAgentPlanPath(cwd: string, inputPath: string): string {
  const trimmed = inputPath.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (!trimmed) throw new Error("请输入项目内的 Markdown 计划文件路径。");
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
}

const samePathKey = (path: string): string =>
  process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

async function resolveProjectPlanTarget(
  agentId: string,
  inputPath: string,
  paseo: Api,
): Promise<string> {
  const snapshot = await paseo.agents.ref(agentId).refresh();
  if (!snapshot?.agent || snapshot.agent.archivedAt) {
    throw new Error("无法为不存在或已归档的会话登记计划。");
  }
  const cwd = await realpath(snapshot.agent.cwd);
  const candidate = resolveAgentPlanPath(snapshot.agent.cwd, inputPath);
  const actual = await realpath(candidate);
  const diff = relative(cwd, actual);
  const sep = process.platform === "win32" ? "\\" : "/";
  if (!diff || diff === ".." || diff.startsWith(`..${sep}`) || isAbsolute(diff)) {
    throw new Error("计划文件必须位于当前会话项目目录内。");
  }
  if (![".md", ".markdown"].includes(extname(actual).toLowerCase())) {
    throw new Error("计划文件必须是 .md 或 .markdown 文件。");
  }
  return actual;
}

/** The identity file beside a plan, kept as written so a failed reset can put it back byte for byte. */
async function readSidecar(planPath: string): Promise<{ raw: string; identity: z.output<typeof identitySchema> } | null> {
  const sidecarPath = `${planPath}.paseo-plan.json`;
  let raw: string;
  try {
    raw = await readFile(sidecarPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return { raw, identity: identitySchema.parse(JSON.parse(raw)) };
}

/** Puts back what a failed registration replaced: the earlier identity file, or no file when there was none. */
async function restoreSidecar(sidecarPath: string, raw: string | null): Promise<void> {
  try {
    if (raw === null) await unlink(sidecarPath);
    else await atomicText(sidecarPath, raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("[plan-checklist] 无法恢复计划身份文件：", err);
  }
}

function errorResult(error: unknown): AgentToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    text: JSON.stringify({ ok: false, error: message }),
    structuredContent: { ok: false, error: message },
    isError: true,
  };
}

function successResult(payload: {
  ok: true;
  event: "start" | "complete";
  planId: string;
  path: string;
  view: PlanView;
}): AgentToolResult {
  return {
    text: JSON.stringify(payload),
    structuredContent: payload,
  };
}

export function createPlanChecklistTools(
  ensureService: (paseo: Api) => Promise<NotificationService>,
): AgentToolDefinition[] {
  const startTool = defineAgentTool({
    name: "plan_checklist_start",
    title: "登记并展示执行计划面板",
    description:
      "登记项目内的 Markdown 检查清单计划文件并在 Paseo 面板展示（首次创建计划后调用；同一文件需作为新计划重新展示时可传 reset: true）。",
    input: z.object({
      path: z.string().trim().min(1).describe("项目内 Markdown 计划文件路径（支持相对 cwd 或绝对路径）"),
      reset: z.boolean().optional().describe("若为 true，为该计划文件签发新 planId 以作为新计划重新展示"),
    }),
    async execute(input, context) {
      try {
        const api = context.paseo as Api;
        const service = await ensureService(api);
        const actualPath = await resolveProjectPlanTarget(context.agent.id, input.path, api);
        const existing = await readSidecar(actualPath);
        // An identity written by another session, or under another path, belongs to its writer. Reusing it is
        // refused; an explicit reset issues a new identity for this session instead, which is how a plan file
        // synced from another machine is taken over without editing anything by hand.
        if (existing && !input.reset && (existing.identity.agentId !== context.agent.id || samePathKey(existing.identity.path) !== samePathKey(actualPath))) {
          throw new Error("该计划文件已归属其他会话或路径已变更，无法直接复用；如需在当前会话作为新计划重新展示，请传入 reset: true。");
        }

        const shouldCreateFresh = !existing || input.reset === true;
        const identity = shouldCreateFresh
          ? {
              version: 1 as const,
              agentId: context.agent.id,
              planId: randomUUID(),
              path: actualPath,
              createdAt: Date.now(),
            }
          : existing!.identity;

        const sidecarPath = `${actualPath}.paseo-plan.json`;
        if (shouldCreateFresh) {
          await atomicJson(sidecarPath, identity);
        }
        try {
          const view = await service.notify({
            ...identity,
            event: "start",
            requestId: randomUUID(),
          });
          // A start of a plan that a newer plan of this session replaced returns the newer plan's view;
          // claiming success would tell the agent its old plan is shown while the panel shows another.
          if (view.plan?.id !== identity.planId) {
            throw new Error("该计划已被本会话的较新计划取代；如需重新展示，请传入 reset: true");
          }
          return successResult({
            ok: true,
            event: "start",
            planId: identity.planId,
            path: actualPath,
            view,
          });
        } catch (notifyErr) {
          // An identity the ledger never registered would leave the file claiming a plan that is not
          // shown, and block the plan it replaced. A reset puts the previous identity back.
          if (shouldCreateFresh) await restoreSidecar(sidecarPath, existing?.raw ?? null);
          throw notifyErr;
        }
      } catch (err) {
        return errorResult(err);
      }
    },
  });

  const completeTool = defineAgentTool({
    name: "plan_checklist_complete",
    title: "标记执行计划面板完成",
    description:
      "在计划文件所有复选框步骤已核验并勾选为 [x] 后，通知 Paseo 计划面板将其标记为已完成。",
    input: z.object({
      path: z.string().trim().min(1).describe("已登记的项目内 Markdown 计划文件路径"),
    }),
    async execute(input, context) {
      try {
        const api = context.paseo as Api;
        const service = await ensureService(api);
        const actualPath = await resolveProjectPlanTarget(context.agent.id, input.path, api);
        const existing = await readSidecar(actualPath);
        if (!existing) {
          throw new Error("未找到该计划文件的登记身份，请先调用 plan_checklist_start。");
        }
        if (existing.identity.agentId !== context.agent.id || samePathKey(existing.identity.path) !== samePathKey(actualPath)) {
          throw new Error("该计划文件归属其他会话，当前会话无权标记完成。");
        }
        const view = await service.notify({
          ...existing.identity,
          event: "complete",
          requestId: randomUUID(),
        });
        // Same guard as start: completing a replaced plan must not claim the panel shows it.
        if (view.plan?.id !== existing.identity.planId) {
          throw new Error("该计划已被本会话的较新计划取代，面板展示的是较新计划；请对当前展示的计划操作");
        }
        return successResult({
          ok: true,
          event: "complete",
          planId: existing.identity.planId,
          path: actualPath,
          view,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  });

  return [startTool, completeTool];
}
