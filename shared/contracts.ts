import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const taskSchema = z.object({
  id: z.string(), text: z.string(), status: z.enum(["pending", "in_progress", "completed"]),
  depth: z.number().int().nonnegative(), group: z.string().optional(),
});
/** A plan is always read from a Markdown file inside the session's project. */
export const fileSourceSchema = z.object({ kind: z.literal("file"), path: z.string() });
export const cardSchema = z.object({
  title: z.string(), tasks: z.array(taskSchema), source: fileSourceSchema, warning: z.string().optional(),
});
export type Card = z.output<typeof cardSchema>;
export const identitySchema = z.object({
  version: z.literal(1), agentId: z.string().min(1).max(256), planId: z.string().uuid(),
  path: z.string().min(1).max(4096), createdAt: z.number().int().nonnegative(),
}).strict();
export const notificationSchema = identitySchema.extend({ event: z.enum(["start", "complete"]), requestId: z.string().uuid() }).strict();
export type Notification = z.output<typeof notificationSchema>;
export const lifecycleSchema = z.object({ id: z.string(), state: z.enum(["active", "completed", "closed"]) });
export const viewSchema = z.object({ card: cardSchema.nullable(), plan: lifecycleSchema.nullable(), visible: z.boolean() });
export type PlanView = z.output<typeof viewSchema>;
/**
 * Streams one session's plan view to a client. The server sends the current view when the subscription
 * opens and again after every change: a start or completion notification, a plan file edit, or a
 * user action through `planRpc`. `visible` is false while the session has no plan to show.
 */
export const planSubscription = defineSubscription({
  name: "plan-checklist.view", input: z.object({ agentId: z.string().min(1).max(256) }).strict(), event: viewSchema,
});
export const planRpc = defineRpc({
  name: "plan-checklist.control",
  input: z.object({ agentId: z.string().min(1).max(256), action: z.enum(["get", "refresh", "close"]), planId: z.string().uuid().optional() }).strict(),
  output: viewSchema,
});
