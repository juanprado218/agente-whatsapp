import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cleanFollowUpText,
  isSendingHour,
  localHour,
  nextFollowUp,
  type FollowUpRow,
} from "./follow-up-rules.ts";

const T0 = new Date("2026-12-17T15:00:00Z").getTime();
const H = 3_600_000;
const at = (hours: number) => new Date(T0 + hours * H).toISOString();
const now = (hours: number) => new Date(T0 + hours * H);

const customer = (hours: number): FollowUpRow => ({
  direction: "in",
  type: "text",
  created_at: at(hours),
  status: "received",
  sender_user_id: null,
  meta: {},
});
const ingrid = (hours: number): FollowUpRow => ({
  direction: "out",
  type: "text",
  created_at: at(hours),
  status: "read",
  sender_user_id: null,
  meta: { batch_id: "b1", ycloud_id: "y" },
});
const followUp = (hours: number, n: number, extra: Record<string, unknown> = {}): FollowUpRow => ({
  direction: "out",
  type: "text",
  created_at: at(hours),
  status: "sent",
  sender_user_id: null,
  meta: { follow_up: n, ...extra },
});

test("first follow-up 3 hours after the AI's last message, not before", () => {
  const rows = [customer(0), ingrid(0.01), ingrid(0.02)];
  assert.equal(nextFollowUp(rows, now(2.9)), null);
  assert.equal(nextFollowUp(rows, now(3.1)), 1);
});

test("second follow-up 20 hours after the customer's last message", () => {
  const rows = [customer(0), ingrid(0.01), followUp(3.1, 1)];
  assert.equal(nextFollowUp(rows, now(19.9)), null);
  assert.equal(nextFollowUp(rows, now(20.1)), 2);
});

test("the second follow-up needs 3 hours after the first", () => {
  // The first went late (night): the second waits.
  const rows = [customer(0), ingrid(0.01), followUp(18, 1)];
  assert.equal(nextFollowUp(rows, now(20.5)), null);
  assert.equal(nextFollowUp(rows, now(21.1)), 2);
});

test("never more than two", () => {
  const rows = [customer(0), ingrid(0.01), followUp(3.1, 1), followUp(20.1, 2)];
  assert.equal(nextFollowUp(rows, now(23)), null);
});

test("never after the 24 hour window (with a 30 minute margin)", () => {
  const rows = [customer(0), ingrid(0.01), followUp(3.1, 1)];
  assert.equal(nextFollowUp(rows, now(23.6)), null);
  assert.equal(nextFollowUp([customer(0), ingrid(0.01)], now(23.6)), null);
});

test("a customer reply starts again from zero", () => {
  const rows = [customer(0), ingrid(0.01), followUp(3.1, 1), followUp(20.1, 2), customer(21), ingrid(21.01)];
  assert.equal(nextFollowUp(rows, now(22)), null);
  assert.equal(nextFollowUp(rows, now(24.1)), 1);
});

test("the customer spoke last: nothing to follow up", () => {
  assert.equal(nextFollowUp([ingrid(0), customer(1)], now(10)), null);
  assert.equal(nextFollowUp([], now(10)), null);
});

test("a person or a system message after the customer: not the AI's conversation", () => {
  const human: FollowUpRow = { ...ingrid(0.5), meta: { origin: "business_app" } };
  const agent: FollowUpRow = { ...ingrid(0.5), sender_user_id: "u1", meta: {} };
  const system: FollowUpRow = { ...ingrid(0.5), meta: { ycloud_id: "y" } };
  for (const row of [human, agent, system]) {
    assert.equal(nextFollowUp([customer(0), ingrid(0.01), row], now(5)), null);
  }
});

test("internal notes and failed sends are ignored", () => {
  const note: FollowUpRow = { ...ingrid(1), type: "system", meta: { internal: true } };
  const failed: FollowUpRow = { ...ingrid(1), status: "failed", meta: {} };
  assert.equal(nextFollowUp([customer(0), ingrid(0.01), note, failed], now(3.1)), 1);
});

test("when the AI decided not to write, the follow-up stops", () => {
  const stop = followUp(3.1, 1, { internal: true, follow_up_stop: true });
  assert.equal(nextFollowUp([customer(0), ingrid(0.01), stop], now(21)), null);
});

test("sending hours: 08:00 to 20:59 in the business's zone", () => {
  const tz = "America/Guayaquil"; // UTC-5
  assert.equal(localHour(new Date("2026-12-17T13:00:00Z"), tz), 8);
  assert.equal(isSendingHour(new Date("2026-12-17T12:59:00Z"), tz), false); // 07:59
  assert.equal(isSendingHour(new Date("2026-12-17T13:00:00Z"), tz), true); // 08:00
  assert.equal(isSendingHour(new Date("2026-12-18T01:59:00Z"), tz), true); // 20:59
  assert.equal(isSendingHour(new Date("2026-12-18T02:00:00Z"), tz), false); // 21:00
  assert.equal(isSendingHour(new Date("2026-12-18T05:00:00Z"), tz), false); // 00:00
});

test("cleanFollowUpText: one message, NO_ENVIAR and empty texts are not sent", () => {
  assert.equal(cleanFollowUpText("¿Te ayudo a elegir? 🧩\n---\nDime el número"), "¿Te ayudo a elegir? 🧩\nDime el número");
  assert.equal(cleanFollowUpText("NO_ENVIAR"), null);
  assert.equal(cleanFollowUpText("  "), null);
  assert.equal(cleanFollowUpText("x".repeat(601)), null);
  assert.equal(cleanFollowUpText("Hoy es 17 de diciembre, así que corresponde el SEGUIMIENTO 2:\n\n¿Te lo separo?"), null);
});
