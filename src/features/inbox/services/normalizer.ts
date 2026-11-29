import { createClient as createSbClient } from "@supabase/supabase-js";
import type { OutboundEcho } from "./kapso-webhook-handler";
import type { ContactRow, ConversationRow, MessageRow } from "../types/index";
import type { ConversationState } from "./state-machine";
import { DEFAULT_COUNTRY_CODE, normalizePhone } from "./phone";

/**
 * The fields every provider's webhook parser produces (YCloud's and Kapso's
 * NormalizedInbound both satisfy it) — all processInbound needs.
 */
export interface InboundMessage {
  from: string;
  /** WhatsApp user id; equals `from` when the sender has no visible number */
  userId?: string | null;
  type: string;
  text: string | null;
  wamid: string;
  customerName: string | null;
  /** The provider's own type, before clamping (e.g. "reaction"). */
  rawType?: string;
  /** When the contact sent it (ISO), per the provider. */
  createTime?: string | null;
}

function svc() {
  return createSbClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}

/** The provider's send time as ISO, or null when it isn't a valid time. */
function sentAt(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Kept here too: callers import them from the normalizer.
export { DEFAULT_COUNTRY_CODE, normalizePhone };

/** The contact already linked to this WhatsApp user id, if any. */
async function contactByUserId(
  supabase: ReturnType<typeof svc>,
  workspaceId: string,
  userId: string,
): Promise<{ id: string; phone: string } | null> {
  const { data } = await supabase
    .from("contacts")
    .select("id, phone")
    .eq("workspace_id", workspaceId)
    .eq("custom_fields->>wa_user_id", userId)
    .limit(1)
    .maybeSingle();
  return (data as { id: string; phone: string } | null) ?? null;
}

/**
 * Which stored address a person with a user id belongs to, so they stay one
 * contact whether or not WhatsApp includes their number in a given message.
 */
async function contactAddress(
  supabase: ReturnType<typeof svc>,
  workspaceId: string,
  phone: string,
  userId: string,
): Promise<string> {
  const known = await contactByUserId(supabase, workspaceId, userId);
  if (phone === userId) return known?.phone ?? userId;
  // The number showed up for someone filed under their user id: move the
  // contact to the number. If the number already has its own contact, the
  // unique constraint rejects this and that contact is used.
  if (known?.phone === userId) {
    await supabase
      .from("contacts")
      .update({ phone })
      .eq("id", known.id)
      .eq("workspace_id", workspaceId);
  }
  return phone;
}

export interface ProcessInboundResult {
  contact: ContactRow;
  conversation: ConversationRow;
  message: MessageRow | null;
}

/**
 * Persists an inbound message and its related contact/conversation records.
 *
 * - Upserts the contact (by workspace_id + phone).
 * - Upserts the conversation (by workspace_id + contact_id + channel),
 *   incrementing unread_count and refreshing last_message_at.
 * - Inserts the message, deduplicating on workspace_id + wamid.
 *   Returns message: null when the wamid already exists.
 */
export async function processInbound(
  workspaceId: string,
  normalized: InboundMessage,
): Promise<ProcessInboundResult> {
  const supabase = svc();

  // Per-workspace default country code for numbers without one.
  const { data: biRow } = await supabase
    .from("business_info")
    .select("structured")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  const defaultCc =
    ((biRow?.structured as { default_country_code?: string } | null)
      ?.default_country_code as string) ?? DEFAULT_COUNTRY_CODE;

  let phone = normalizePhone(normalized.from, defaultCc);
  const userId = normalized.userId ?? null;
  if (userId) phone = await contactAddress(supabase, workspaceId, phone, userId);

  // 1. Upsert contact
  // A user messaging the business first is implicit opt-in for service
  // messages within the 24h window, so inbound contacts are opted in — unless
  // they opted out explicitly: trg_contacts_opt_out keeps opt_in false while
  // their phone is in contact_opt_outs.
  const { data: contactData, error: contactError } = await supabase
    .from("contacts")
    .upsert(
      {
        workspace_id: workspaceId,
        phone,
        // Only update name when the incoming value is non-null
        name: normalized.customerName,
        opt_in: true,
        opt_in_at: new Date().toISOString(),
      },
      {
        onConflict: "workspace_id,phone",
        ignoreDuplicates: false,
      },
    )
    .select()
    .single();

  if (contactError || !contactData) {
    throw new Error(
      `[normalizer] contact upsert failed: ${contactError?.message}`,
    );
  }

  const contact = contactData as ContactRow;

  // Remember the user id: later messages may come without the number.
  const fields =
    (contact as { custom_fields?: Record<string, unknown> | null }).custom_fields ?? {};
  if (userId && fields.wa_user_id !== userId) {
    const { error } = await supabase
      .from("contacts")
      .update({ custom_fields: { ...fields, wa_user_id: userId } })
      .eq("id", contact.id)
      .eq("workspace_id", workspaceId);
    if (error) console.warn("[normalizer] could not save the WhatsApp user id");
  }

  // 2. Upsert conversation — reset 24h window on every inbound
  const windowExpiresAt = new Date(
    Date.now() + 24 * 60 * 60 * 1000,
  ).toISOString();

  const { data: convData, error: convError } = await supabase
    .from("conversations")
    .upsert(
      {
        workspace_id: workspaceId,
        contact_id: contact.id,
        channel: "whatsapp",
        last_message_at: new Date().toISOString(),
        window_expires_at: windowExpiresAt,
        unread_count: 1,
      },
      {
        onConflict: "workspace_id,contact_id,channel",
        ignoreDuplicates: false,
      },
    )
    .select()
    .single();

  if (convError || !convData) {
    throw new Error(
      `[normalizer] conversation upsert failed: ${convError?.message}`,
    );
  }

  const conversation = convData as ConversationRow;

  // 3. Insert message — deduplicate on wamid
  const { data: msgData, error: msgError } = await supabase
    .from("messages")
    .upsert(
      {
        workspace_id: workspaceId,
        conversation_id: conversation.id,
        direction: "in" as const,
        type: normalized.type,
        body: normalized.text,
        wamid: normalized.wamid,
        status: "delivered",
        meta: {
          from_name: normalized.customerName,
          // When the contact sent it: STOP/START are settled by this time.
          ...(sentAt(normalized.createTime) ? { sent_at: sentAt(normalized.createTime) } : {}),
          // Kept in the thread, never answered: the webhook doesn't batch it,
          // and this keeps the orphan reconciler from batching it either.
          ...(normalized.rawType === "reaction" ? { no_reply: true } : {}),
        },
      },
      {
        onConflict: "workspace_id,wamid",
        ignoreDuplicates: true,
      },
    )
    .select()
    .single();

  // ignoreDuplicates: true means a conflict returns no rows — treat as dedup
  if (msgError && msgError.code !== "PGRST116") {
    throw new Error(`[normalizer] message insert failed: ${msgError?.message}`);
  }

  const message = msgData ? (msgData as MessageRow) : null;

  // 4. STOP / START: applied by the database in the same statement that
  //    stored the message (trg_messages_opt_out), so a failure fails the
  //    insert and the webhook is retried, and a redelivery (not inserted)
  //    never re-applies an old STOP.

  // F8-D1: media download hooks in here when message.type !== 'text' and message is not a dedup.
  // The webhook handler extracts the media `link` from the raw provider payload and passes it
  // alongside the NormalizedInbound. Once available, the call pattern is:
  //
  //   if (message && normalized.mediaLink && normalized.type !== 'text') {
  //     void downloadAndStoreMedia({ link: normalized.mediaLink, apiKey, workspaceId, ... })
  //       .then((meta) => meta && patchMessageMedia(workspaceId, message.id, meta))
  //   }
  //
  // See media-handler.ts for downloadAndStoreMedia() and patchMessageMedia().
  // NormalizedInbound extension (mediaLink field) + webhook wiring is D2 scope.

  return { contact, conversation, message };
}

export interface ProcessEchoResult {
  /** Null when the echo belongs to a conversation we've never seen */
  conversationId: string | null;
  /** False when the wamid was already recorded */
  inserted: boolean;
  /** True when this echo handed the conversation to the human */
  aiDisabled: boolean;
}

/**
 * Records a message the business sent from the WhatsApp Business App
 * (coexistence) and hands the conversation over to the human.
 *
 * Turning `ai_enabled` off is the point: someone picked up the phone and
 * answered, so the agent must stop replying over them. It is the same handoff
 * the app already has, just triggered from the phone instead of the inbox — and
 * the operator re-enables it there when they're done.
 *
 * Deliberately does NOT touch `window_expires_at`: only inbound messages reopen
 * Meta's 24h window, and an outbound must never appear to extend it.
 */
export async function processOutboundEcho(
  workspaceId: string,
  echo: OutboundEcho,
): Promise<ProcessEchoResult> {
  const supabase = svc();

  const { data: biRow } = await supabase
    .from("business_info")
    .select("structured")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  const defaultCc =
    ((biRow?.structured as { default_country_code?: string } | null)
      ?.default_country_code as string) ?? DEFAULT_COUNTRY_CODE;

  const phone = normalizePhone(echo.to, defaultCc);

  // Look up rather than upsert: an echo is not opt-in evidence, and a business
  // messaging someone first must not silently mark them as having consented.
  let { data: contactRow } = await supabase
    .from("contacts")
    .select("id")
    .eq("workspace_id", workspaceId)
    .eq("phone", phone)
    .maybeSingle();

  // Someone filed under their user id, whose number the echo does carry.
  if (!contactRow && echo.userId) {
    contactRow = await contactByUserId(supabase, workspaceId, echo.userId);
  }

  if (!contactRow) {
    // The human started a brand-new thread from their phone. We have no contact
    // and no consent record, so we don't invent either.
    return { conversationId: null, inserted: false, aiDisabled: false };
  }

  const contactId = (contactRow as { id: string }).id;

  const { data: convRow } = await supabase
    .from("conversations")
    .select("id, state, ai_enabled")
    .eq("workspace_id", workspaceId)
    .eq("contact_id", contactId)
    .eq("channel", "whatsapp")
    .maybeSingle();

  if (!convRow) {
    return { conversationId: null, inserted: false, aiDisabled: false };
  }

  const conversation = convRow as {
    id: string;
    state: ConversationState;
    ai_enabled: boolean;
  };

  const { data: msgData, error: msgError } = await supabase
    .from("messages")
    .upsert(
      {
        workspace_id: workspaceId,
        conversation_id: conversation.id,
        direction: "out" as const,
        type: echo.type,
        body: echo.text,
        wamid: echo.wamid,
        status: "sent",
        // `origin` is what lets the 24h guard recognise this as a record of an
        // already-delivered message rather than a new send.
        meta: { origin: "business_app" },
      },
      { onConflict: "workspace_id,wamid", ignoreDuplicates: true },
    )
    .select()
    .single();

  if (msgError && msgError.code !== "PGRST116") {
    throw new Error(`[normalizer] echo insert failed: ${msgError.message}`);
  }

  // Duplicate delivery — Kapso retries, and its signature has no replay window.
  if (!msgData) {
    return {
      conversationId: conversation.id,
      inserted: false,
      aiDisabled: false,
    };
  }

  // Hand the conversation to the human. This must go through applyTransition,
  // not a manual ai_enabled flip: the buffer's decision engine gates on
  // conversations.state, so flipping the flag alone would leave the agent
  // replying over the person. 'human_active' (not 'handoff_pending') is the
  // right target — somebody already answered, so notifying the team to pick it
  // up would be wrong.
  let aiDisabled = false;
  if (conversation.state !== "human_active") {
    const { applyTransition } = await import("./decision-engine");
    const { canTransition } = await import("./state-machine");
    if (canTransition(conversation.state, "human_active")) {
      try {
        await applyTransition(conversation.id, "human_active", {
          trigger: "business_app",
          workspaceId,
        });
        aiDisabled = true;
      } catch (err) {
        // A committed message beats a failed transition — log and move on.
        console.error(
          "[normalizer] echo handoff transition failed:",
          err instanceof Error ? err.message : "unknown",
        );
      }
    }
  }

  await supabase
    .from("conversations")
    .update({ last_message_at: echo.createTime })
    .eq("id", conversation.id)
    .eq("workspace_id", workspaceId);

  return { conversationId: conversation.id, inserted: true, aiDisabled };
}
