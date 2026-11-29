import type { SupabaseClient } from "@supabase/supabase-js";
import { applyTransition } from "./decision-engine";

/** How long the business must be silent before the agent takes the chat back. */
export const PHONE_IDLE_MS = 2 * 60 * 60 * 1000;

/**
 * Turns the AI back on for a conversation that a reply from the phone had
 * silenced, once nobody on the business side has written for PHONE_IDLE_MS.
 * Called when the customer writes, so the agent never speaks on its own.
 *
 * Only a handoff caused by the phone qualifies: a conversation waiting for a
 * person (handoff_pending), or one switched off from the inbox, stays as it is.
 * Any doubt (a failed read, a lost race) leaves the AI off.
 */
export async function resumeAiIfPhoneIdle(
  db: SupabaseClient,
  workspaceId: string,
  conversationId: string,
  now: number = Date.now(),
): Promise<boolean> {
  try {
    const { data: conv, error: convError } = await db
      .from("conversations")
      .select("state")
      .eq("id", conversationId)
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (convError || conv?.state !== "human_active") return false;

    const { data: change, error: changeError } = await db
      .from("events")
      .select("payload")
      .eq("workspace_id", workspaceId)
      .eq("conversation_id", conversationId)
      .eq("type", "state_change")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const trigger = (change?.payload as { trigger?: string } | null)?.trigger;
    if (changeError || trigger !== "business_app") return false;

    const { data: last, error: lastError } = await db
      .from("messages")
      .select("created_at")
      .eq("workspace_id", workspaceId)
      .eq("conversation_id", conversationId)
      .eq("direction", "out")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastError || !last) return false;
    if (!(now - Date.parse(last.created_at as string) >= PHONE_IDLE_MS)) return false;

    await applyTransition(conversationId, "ai_active", {
      trigger: "phone_idle",
      workspaceId,
    });
    return true;
  } catch (err) {
    console.error(
      "[auto-resume] left the AI off:",
      err instanceof Error ? err.message : "unknown",
    );
    return false;
  }
}
