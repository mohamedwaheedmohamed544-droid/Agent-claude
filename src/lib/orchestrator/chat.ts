import { query, queryOne } from "../db";
import { badRequest, notFound } from "../errors";
import { searchMemory } from "../memory/store";
import { publicError } from "../public-errors";
import { redactSecrets } from "../security/crypto";
import { DEFAULT_CLEARANCE, maxLevel } from "../security/classification";
import { createTaskFromPlan, kickTask } from "./engine";
import { assignableAgents } from "../agents/store";
import { planRequest, validatePlan, PlanValidationError, type Plan } from "./planner";

export interface ChatInput {
  workspaceId: string;
  userId: string;
  locale: "en" | "ar";
  conversationId?: string | null;
  text: string;
  fileIds?: string[];
  /** Assign directly to one specialist (office "Assign task"): skips planning, still runs through the engine. */
  targetAgent?: string | null;
  /** Ask the orchestrator to convene a meeting of these specialists about `text`. */
  meetingParticipants?: string[] | null;
}

export interface MessageRow {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  agentSlug: string | null;
  taskId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

const MSG_COLS = `id, role, content, agent_slug AS "agentSlug", task_id AS "taskId", metadata, created_at AS "createdAt"`;

export async function handleChatMessage(input: ChatInput): Promise<{ conversationId: string; userMessage: MessageRow; reply: MessageRow; taskId: string | null; plan: Plan }> {
  const text = input.text.trim();
  if (!text) throw badRequest("Message is empty");
  if (text.length > 20_000) throw badRequest("Message is too long (max 20,000 characters)");

  let conversationId = input.conversationId ?? null;
  if (conversationId) {
    const c = await queryOne("SELECT 1 FROM conversations WHERE id=$1 AND workspace_id=$2 AND user_id=$3", [conversationId, input.workspaceId, input.userId]);
    if (!c) throw notFound("Conversation not found");
  } else {
    const c = await queryOne<{ id: string }>(
      "INSERT INTO conversations(workspace_id, user_id, title) VALUES ($1,$2,$3) RETURNING id",
      [input.workspaceId, input.userId, text.replace(/\s+/g, " ").slice(0, 80)],
    );
    conversationId = c!.id;
  }

  let attachments: Array<{ id: string; filename: string }> = [];
  let attachmentLevels: string[] = [];
  if (input.fileIds?.length) {
    const files = await query<{ id: string; filename: string; classification: string }>(
      "SELECT id, filename, classification FROM knowledge_files WHERE workspace_id=$1 AND id = ANY($2::uuid[])", [input.workspaceId, input.fileIds],
    );
    attachments = files.map((f) => ({ id: f.id, filename: f.filename }));
    attachmentLevels = files.map((f) => f.classification);
  }

  // Load history BEFORE inserting the new message. Each row's own metadata.classification (KM-3, set below) is
  // folded in below: a prior turn can embed confidential content into this one's prompt via historyText
  // (see planner.ts), so this call must be classified at least as high as anything history is about to carry in.
  // A row with no classification (every message inserted before this correction) defaults to "internal" via
  // maxLevel()/rank()'s existing null-handling -- additive only, but this default is NOT an affirmed policy
  // choice for the historical backlog: see the open decision D-KM3-LEGACY in DECISION_REGISTER.md §E.
  const history = (await query<{ role: "user" | "assistant"; content: string; metadata: { classification?: string } }>(
    `SELECT role, content, metadata FROM messages WHERE conversation_id=$1 AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 12`,
    [conversationId],
  )).reverse();
  const historyLevels = history.map((m) => m.metadata?.classification);

  const [memories, assignable] = await Promise.all([
    // Like agents, the planner only sees memory up to the default clearance; restricted memory never reaches it.
    searchMemory(input.workspaceId, input.userId, text, { limit: 5, clearance: DEFAULT_CLEARANCE }).catch(() => []),
    assignableAgents(input.workspaceId),
  ]);
  // KM-3 / KM-3b: the highest classification of everything this turn's prompt is built from — the history it
  // quotes back (historyLevels), the memory retrieved for it, and its own attachments. Recorded on every message
  // this turn inserts (below) so the NEXT turn's historyLevels sees it, instead of starting over from "internal".
  const classification = maxLevel(...historyLevels, ...memories.map((m) => m.classification), ...attachmentLevels);

  const userMessage = (await queryOne<MessageRow>(
    `INSERT INTO messages(conversation_id, workspace_id, user_id, role, content, metadata) VALUES ($1,$2,$3,'user',$4,$5) RETURNING ${MSG_COLS}`,
    [conversationId, input.workspaceId, input.userId, redactSecrets(text), { attachments, classification }],
  ))!;

  const activeAgents = assignable.map((a) => a.slug);
  const meetingCapable = assignable.filter((a) => a.config.relationships.canJoinMeetings).map((a) => a.slug);
  const roster = assignable.map((a) => ({
    slug: a.slug, nameAr: a.nameAr, roleTitle: a.roleTitle, description: a.description, main: a.config.responsibilities.main,
    skills: a.skills.map((s) => s.name), supervisor: a.config.relationships.supervisor, canJoinMeetings: a.config.relationships.canJoinMeetings,
  }));

  const objective = attachments.length ? `${text}\n\n[Attached files: ${attachments.map((a) => `${a.filename} (id ${a.id})`).join(", ")}]` : text;
  let plan: Plan;
  try {
    if (input.targetAgent || input.meetingParticipants?.length) {
      if (input.targetAgent && !activeAgents.includes(input.targetAgent)) throw badRequest(`Agent ${input.targetAgent} is not available`);
      const title = text.replace(/\s+/g, " ").slice(0, 80);
      plan = validatePlan({
        mode: "single", title, reply: null,
        steps: [input.meetingParticipants?.length
          ? { key: "meeting", kind: "meeting", agent: input.meetingParticipants[0], participants: input.meetingParticipants, title, instruction: objective, expected_output: "Decisions and action items", depends_on: [], condition: null }
          : { key: "assigned", kind: "agent", agent: input.targetAgent!, participants: [], title, instruction: objective, expected_output: "Completed assignment", depends_on: [], condition: null }],
      }, activeAgents, meetingCapable);
    } else plan = await planRequest({
      workspaceId: input.workspaceId, userId: input.userId, request: objective,
      history: history.map(({ role, content }) => ({ role, content })), attachments,
      memoryContext: memories.map((m) => m.content), roster, locale: input.locale,
      classification,
    });
  } catch (e) {
    const pub = e instanceof PlanValidationError ? { code: "plan_invalid", message: e.message } : publicError(e);
    await queryOne(
      `INSERT INTO messages(conversation_id, workspace_id, role, content, agent_slug, metadata) VALUES ($1,$2,'assistant',$3,'orchestrator',$4) RETURNING id`,
      [conversationId, input.workspaceId, `I couldn't plan this request: ${pub.message}`, { kind: "error", code: pub.code }],
    );
    if (e instanceof PlanValidationError) throw badRequest(e.message);
    throw e;
  }

  let reply: MessageRow;
  let taskId: string | null = null;
  if (plan.mode === "direct") {
    reply = (await queryOne<MessageRow>(
      `INSERT INTO messages(conversation_id, workspace_id, role, content, agent_slug, metadata) VALUES ($1,$2,'assistant',$3,'orchestrator',$4) RETURNING ${MSG_COLS}`,
      [conversationId, input.workspaceId, redactSecrets(plan.reply ?? ""), { kind: "direct", classification }],
    ))!;
  } else {
    // KM-3: task instructions are derived from `objective` (this turn's text/attachments, not history or memory),
    // so classifying the step instructions themselves is a separate, explicitly unresolved dependency (D-R1:
    // RT-1..RT-3, not yet implemented — DECISION_REGISTER.md §E), not addressed here. The stored message is
    // still tagged, so the next conversation turn sees it.
    taskId = await createTaskFromPlan({ workspaceId: input.workspaceId, userId: input.userId, conversationId, objective, plan });
    const agents = [...new Set(plan.steps.map((s) => s.agent))];
    const content = input.locale === "ar"
      ? `بدأت المهمة "${plan.title}" — ${plan.steps.length} خطوة/خطوات بواسطة: ${agents.join("، ")}.`
      : `Started task "${plan.title}" — ${plan.steps.length} step(s) handled by: ${agents.join(", ")}.`;
    reply = (await queryOne<MessageRow>(
      `INSERT INTO messages(conversation_id, workspace_id, role, content, agent_slug, task_id, metadata) VALUES ($1,$2,'assistant',$3,'orchestrator',$4,$5) RETURNING ${MSG_COLS}`,
      [conversationId, input.workspaceId, content, taskId, { kind: "task_started", classification, plan: { mode: plan.mode, steps: plan.steps.map((s) => ({ key: s.key, agent: s.agent, title: s.title, depends_on: s.depends_on })) } }],
    ))!;
    kickTask(taskId);
  }
  await query("UPDATE conversations SET updated_at=now() WHERE id=$1", [conversationId]);
  return { conversationId, userMessage, reply, taskId, plan };
}

export async function listMessages(workspaceId: string, userId: string, conversationId: string): Promise<MessageRow[]> {
  const c = await queryOne("SELECT 1 FROM conversations WHERE id=$1 AND workspace_id=$2 AND user_id=$3", [conversationId, workspaceId, userId]);
  if (!c) throw notFound("Conversation not found");
  return query<MessageRow>(`SELECT ${MSG_COLS} FROM messages WHERE conversation_id=$1 ORDER BY created_at ASC LIMIT 500`, [conversationId]);
}
