import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInbound, parseOutboundEcho } from "./ycloud-webhook-handler.ts";
import { isUserId, normalizePhone } from "./phone.ts";
import { sendText } from "./ycloud-client.ts";

const ID = "CA.13491208655302741918";

const inbound = (extra: Record<string, unknown>) => ({
  type: "whatsapp.inbound_message.received",
  whatsappInboundMessage: {
    wamid: "wamid.1",
    to: "+593900000000",
    type: "text",
    text: { body: "Hola" },
    customerProfile: { name: "Ana" },
    ...extra,
  },
});

test("a message with only a user id is accepted, addressed by that id", () => {
  const parsed = parseInbound(inbound({ fromUserId: ID }));
  assert.equal(parsed?.from, ID);
  assert.equal(parsed?.userId, ID);
  assert.equal(parsed?.text, "Hola");
});

test("with both, the number is the address and the id is kept", () => {
  const parsed = parseInbound(inbound({ from: "+15145550100", fromUserId: ID }));
  assert.equal(parsed?.from, "+15145550100");
  assert.equal(parsed?.userId, ID);
});

test("with neither number nor id there is nothing to file", () => {
  assert.equal(parseInbound(inbound({})), null);
});

test("a user id is never turned into a phone number", () => {
  assert.equal(normalizePhone(ID, "593"), ID);
  assert.equal(isUserId("US.ENT.11815799212886844830"), true);
  assert.equal(isUserId("+593 99 000 0000"), false);
});

test("a reply from the phone to someone without a number is recognised", () => {
  const echo = parseOutboundEcho({
    type: "whatsapp.smb.message.echoes",
    whatsappMessage: {
      wamid: "wamid.2",
      from: "+593900000000",
      toUserId: ID,
      type: "text",
      text: { body: "Ya te ayudo" },
    },
  });
  assert.equal(echo?.to, ID);
  assert.equal(echo?.userId, ID);
});

test("sending uses `recipient` for a user id and `to` for a number", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ id: "1" }), { status: 200 });
  });
  for (const to of [ID, "+15145550100"]) {
    await sendText({ apiKey: "k", from: "+593900000000", to, body: "Hola" });
  }
  assert.equal(bodies[0].recipient, ID);
  assert.equal("to" in bodies[0], false);
  assert.equal(bodies[1].to, "+15145550100");
});
