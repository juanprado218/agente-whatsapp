// ──────────────────────────────────────────────────────────────────────────────
// Seguimiento automático a clientes que dejaron de responder.
//
// Lo llama cada minuto la ruta /api/cron/automations, con lo que queda de su
// presupuesto. Solo corre en los workspaces cuya integración de WhatsApp tiene
// `config.follow_up_enabled = true`. Las reglas de cuándo escribir están en
// follow-up-rules.ts; el texto lo escribe la IA con las instrucciones activas
// (su sección SEGUIMIENTO), y puede decidir no escribir (NO_ENVIAR).
//
// Dos ticks que se pisan no mandan dos veces: antes de escribir, el tick
// reclama la conversación moviendo `last_message_at` con un UPDATE
// condicionado al valor que leyó; solo uno lo gana.
// ──────────────────────────────────────────────────────────────────────────────

import { createClient as createSbClient, type SupabaseClient } from "@supabase/supabase-js";
import { generateChatReply, getWorkspaceModel } from "./openrouter";
import { recordLlmUsage } from "./cost-tracker";
import { enforceCostPolicy } from "./cost-enforcer";
import { enforceModelPolicy } from "./model-policy";
import { dispatchText } from "./dispatch";
import { resolveSystemPrompt } from "./prompt-resolver";
import { buildSystemPrompt } from "./prompt-builder";
import { buildBusinessInfoContext, buildNowContext, getBusinessInfo } from "./business-info";
import { getConversationHistory } from "./conversation-history";
import { conversationContactOptedOut } from "./opt-out";
import { promisesHuman } from "./reply-parts";
import { WHATSAPP_PROVIDERS } from "./whatsapp-provider";
import { getActiveAgent } from "@/features/agents/services/active-agent";
import { resolveWorkspaceTimezone } from "@/features/automations/lib/workspace-timezone";
import {
  FIRST_FOLLOW_UP_AFTER_MS,
  WINDOW_MS,
  cleanFollowUpText,
  followUpInstruction,
  isSendingHour,
  nextFollowUp,
  type FollowUpRow,
} from "./follow-up-rules";

/** Tope por tick: cada seguimiento es una llamada al modelo y un envío. */
const MAX_PER_TICK = 3;
/** No empezar uno nuevo si queda menos que esto del presupuesto del tick. */
const MIN_TIME_LEFT_MS = 5_000;
const HISTORY_LIMIT = 16;

export interface FollowUpTally {
  sent: number;
  skipped: number;
  failed: number;
  error?: string;
}

function svc(): SupabaseClient {
  return createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

interface CandidateConversation {
  id: string;
  workspace_id: string;
  contact_id: string;
  last_message_at: string;
  summary: string | null;
}

export async function runFollowUps(deadline: number, now = new Date()): Promise<FollowUpTally> {
  const tally: FollowUpTally = { sent: 0, skipped: 0, failed: 0 };
  const db = svc();

  const { data: integrations, error } = await db
    .from("integrations")
    .select("workspace_id")
    .eq("enabled", true)
    .in("provider", [...WHATSAPP_PROVIDERS])
    .filter("config->>follow_up_enabled", "eq", "true");
  if (error) {
    console.error("[follow-up] integrations lookup failed:", error.message);
    return { ...tally, error: "integrations_lookup_failed" };
  }

  let attempts = 0;
  for (const { workspace_id: workspaceId } of integrations ?? []) {
    if (attempts >= MAX_PER_TICK || Date.now() > deadline - MIN_TIME_LEFT_MS) break;

    const timeZone = await resolveWorkspaceTimezone(db, workspaceId as string);
    // Sin zona no se adivina: nunca escribirle a alguien de madrugada.
    if (!timeZone || !isSendingHour(now, timeZone)) continue;

    const { data: convs, error: convErr } = await db
      .from("conversations")
      .select("id, workspace_id, contact_id, last_message_at, summary")
      .eq("workspace_id", workspaceId)
      .eq("state", "ai_active")
      .eq("ai_enabled", true)
      .gt("window_expires_at", now.toISOString())
      .lt("last_message_at", new Date(now.getTime() - FIRST_FOLLOW_UP_AFTER_MS).toISOString())
      .gt("last_message_at", new Date(now.getTime() - WINDOW_MS).toISOString())
      .order("last_message_at", { ascending: true })
      .limit(25);
    if (convErr) {
      console.error("[follow-up] conversations lookup failed:", convErr.message);
      tally.error = "conversations_lookup_failed";
      continue;
    }
    if (!convs || convs.length === 0) continue;

    // Un día con el presupuesto agotado no se gasta en seguimientos.
    const cost = await enforceCostPolicy(workspaceId as string);
    if (cost.policy === "cut") continue;

    for (const conv of convs as CandidateConversation[]) {
      if (attempts >= MAX_PER_TICK || Date.now() > deadline - MIN_TIME_LEFT_MS) break;
      try {
        const outcome = await followUpConversation(db, conv, timeZone, now);
        if (outcome === "not_due") continue;
        attempts++;
        tally[outcome]++;
      } catch (err) {
        attempts++;
        tally.failed++;
        console.error("[follow-up] conversation failed:", {
          conversationId: conv.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return tally;
}

type Row = FollowUpRow & { body: string | null };

async function loadRows(db: SupabaseClient, conversationId: string): Promise<Row[]> {
  const { data, error } = await db
    .from("messages")
    .select("direction, type, body, created_at, status, sender_user_id, meta")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .limit(40);
  if (error) throw new Error(`messages lookup failed: ${error.message}`);
  return ((data ?? []) as Row[]).reverse();
}

function lastInboundAt(rows: FollowUpRow[]): string | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].direction === "in") return rows[i].created_at;
  }
  return null;
}

async function followUpConversation(
  db: SupabaseClient,
  conv: CandidateConversation,
  timeZone: string,
  now: Date,
): Promise<"sent" | "skipped" | "failed" | "not_due"> {
  const rows = await loadRows(db, conv.id);
  const n = nextFollowUp(rows, now);
  if (n === null) return "not_due";
  const lastIn = lastInboundAt(rows)!;

  // STOP corta todo lo proactivo, y un seguimiento lo es.
  if (await conversationContactOptedOut(db, conv.workspace_id, conv.id)) return "not_due";

  // Reclamo: solo un tick sigue. Mover last_message_at además deja la
  // conversación fuera de la búsqueda durante 3 h si lo de abajo falla.
  const { data: claimed, error: claimErr } = await db
    .from("conversations")
    .update({ last_message_at: now.toISOString() })
    .eq("id", conv.id)
    .eq("state", "ai_active")
    .eq("last_message_at", conv.last_message_at)
    .select("id");
  if (claimErr) throw new Error(`claim failed: ${claimErr.message}`);
  if (!claimed || claimed.length === 0) return "not_due";

  const hoursSilent = (now.getTime() - new Date(lastIn).getTime()) / 3_600_000;
  const generated = await generateFollowUp(conv, timeZone, n, hoursSilent);

  // El cliente pudo escribir mientras la IA pensaba, o alguien tomó la conversación.
  const [{ data: newer }, { data: live }] = await Promise.all([
    db
      .from("messages")
      .select("id")
      .eq("conversation_id", conv.id)
      .eq("direction", "in")
      .gt("created_at", lastIn)
      .limit(1),
    db.from("conversations").select("state").eq("id", conv.id).maybeSingle(),
  ]);
  if ((newer && newer.length > 0) || (live as { state?: string } | null)?.state !== "ai_active") {
    return "skipped";
  }

  // Falla del modelo (o sin sección SEGUIMIENTO): nada se envía y, por el
  // reclamo, se vuelve a intentar en 3 h si la ventana todavía lo permite.
  if (generated === null) return "failed";
  const text = cleanFollowUpText(generated);
  // Un seguimiento nunca promete una persona: eso lo hace la conversación normal.
  // El segundo nunca repite el primero palabra por palabra.
  const previous = rows.find((r) => r.meta?.follow_up === 1 && r.created_at > lastIn)?.body;
  if (text === null || promisesHuman(text) || (previous && previous.trim() === text)) {
    await db.from("messages").insert({
      workspace_id: conv.workspace_id,
      conversation_id: conv.id,
      direction: "out",
      type: "system",
      body: `Seguimiento automático ${n}: la IA decidió no escribirle al cliente.`,
      status: "sent",
      meta: { internal: true, follow_up: n, follow_up_stop: true },
    });
    return "skipped";
  }

  const result = await dispatchText({
    workspaceId: conv.workspace_id,
    conversationId: conv.id,
    body: text,
    noteWhenBlocked: true,
    meta: { follow_up: n },
  });
  if (!result.ok) {
    console.error("[follow-up] not sent:", { conversationId: conv.id, code: result.errorCode });
    return "failed";
  }
  return "sent";
}

/** El texto del seguimiento, o null si la llamada al modelo falló. */
async function generateFollowUp(
  conv: CandidateConversation,
  timeZone: string,
  n: 1 | 2,
  hoursSilent: number,
): Promise<string | null> {
  const workspaceId = conv.workspace_id;
  const activeAgent = await getActiveAgent(workspaceId);
  const [resolvedPrompt, businessInfo, history] = await Promise.all([
    resolveSystemPrompt(workspaceId, activeAgent ? { mode: activeAgent.type } : {}),
    getBusinessInfo(workspaceId),
    getConversationHistory(conv.id, { limit: HISTORY_LIMIT, workspaceId }),
  ]);
  // Sin instrucciones publicadas no hay sección SEGUIMIENTO que seguir.
  if (!resolvedPrompt?.body.includes("SEGUIMIENTO")) return null;

  const structured = businessInfo?.structured as { name?: string } | null;
  const systemPrompt = buildSystemPrompt({
    nowContext: buildNowContext(timeZone),
    bizContext: buildBusinessInfoContext(businessInfo),
    promptBase: resolvedPrompt.body,
    followUp: true,
    summary: typeof conv.summary === "string" ? conv.summary.trim() : "",
    responseStyle: activeAgent?.config.responseStyle ?? null,
    guardrails: resolvedPrompt.guardrails ?? null,
    vars: {
      agentName: activeAgent?.name ?? null,
      businessName: structured?.name ?? null,
      contactName: null,
    },
  });

  const db = svc();
  const model = await enforceModelPolicy(
    db,
    workspaceId,
    await getWorkspaceModel(workspaceId),
    "agent_turn",
  );

  try {
    const reply = await generateChatReply({
      model,
      systemPrompt,
      workspaceId,
      maxOutputTokens: 300,
      messages: [...history, { role: "user", content: followUpInstruction(n, hoursSilent) }],
    });
    try {
      await recordLlmUsage({
        workspaceId,
        conversationId: conv.id,
        contactId: conv.contact_id,
        model,
        promptTokens: reply.promptTokens,
        completionTokens: reply.completionTokens,
      });
    } catch (err) {
      console.error("[follow-up] recordLlmUsage failed:", err instanceof Error ? err.message : err);
    }
    return reply.text;
  } catch (err) {
    console.error("[follow-up] model call failed:", err instanceof Error ? err.message : err);
    return null;
  }
}
