import assert from "node:assert/strict";
import { test, mock } from "node:test";

const transitions: Array<[string, string, unknown]> = [];
mock.module("@/features/inbox/services/decision-engine.ts", {
  exports: {
    applyTransition: async (id: string, to: string, opts: unknown) => {
      transitions.push([id, to, opts]);
    },
  },
});

const { resumeAiIfPhoneIdle, PHONE_IDLE_MS } = await import("./auto-resume.ts");

const NOW = Date.parse("2026-11-28T20:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function db(rows: Record<string, unknown>, failing?: string) {
  return {
    from: (table: string) => {
      const q: any = {
        select: () => q,
        eq: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () =>
          table === failing
            ? { data: null, error: { message: "boom" } }
            : { data: rows[table] ?? null, error: null },
      };
      return q;
    },
  } as any;
}

const silencedByPhone = (idleMs: number) => ({
  conversations: { state: "human_active" },
  events: { payload: { trigger: "business_app" } },
  messages: { created_at: ago(idleMs) },
});

async function run(rows: Record<string, unknown>, failing?: string) {
  transitions.length = 0;
  return resumeAiIfPhoneIdle(db(rows, failing), "ws_1", "conv_1", NOW);
}

test("after two hours of silence the agent takes the chat back", async () => {
  assert.equal(PHONE_IDLE_MS, 2 * 60 * 60 * 1000);
  assert.equal(await run(silencedByPhone(PHONE_IDLE_MS)), true);
  assert.deepEqual(transitions, [
    ["conv_1", "ai_active", { trigger: "phone_idle", workspaceId: "ws_1" }],
  ]);
});

test("before two hours the person keeps the chat", async () => {
  assert.equal(await run(silencedByPhone(PHONE_IDLE_MS - 1000)), false);
  assert.equal(transitions.length, 0);
});

test("only a handoff caused by the phone is undone", async () => {
  const old = silencedByPhone(PHONE_IDLE_MS * 5);
  for (const rows of [
    { ...old, conversations: { state: "handoff_pending" } },
    { ...old, conversations: { state: "paused" } },
    { ...old, events: { payload: { trigger: "manual" } } },
    { ...old, events: null },
    { ...old, messages: null },
  ]) {
    assert.equal(await run(rows), false, JSON.stringify(rows));
    assert.equal(transitions.length, 0);
  }
});

test("a failed read leaves the AI off", async () => {
  for (const table of ["conversations", "events", "messages"]) {
    assert.equal(await run(silencedByPhone(PHONE_IDLE_MS * 2), table), false, table);
    assert.equal(transitions.length, 0);
  }
});
