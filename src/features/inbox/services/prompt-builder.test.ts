import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSystemPrompt } from "./prompt-builder.ts";

const TOOL_HONESTY_HEADING = "## Honestidad sobre tus capacidades";

test("TOOL_HONESTY_NOTE is always present, even with only the required parts", () => {
  const result = buildSystemPrompt({
    nowContext: "now",
    bizContext: "biz",
    promptBase: "base",
  });

  assert.match(result, new RegExp(TOOL_HONESTY_HEADING));
  assert.match(
    result,
    /NUNCA prometas una acción/,
    "expected the never-promise instruction to be present",
  );
  // Sin esto el modelo enumera sus limitaciones ante un simple "Hola".
  assert.match(
    result,
    /NUNCA anuncies, enumeres ni aclares tus limitaciones/,
    "expected the tool-honesty note to be explicitly reactive",
  );
});

test("TOOL_HONESTY_NOTE comes after the guardrails block when guardrails are configured", () => {
  const result = buildSystemPrompt({
    nowContext: "now",
    bizContext: "biz",
    promptBase: "base",
    guardrails: {
      rules: ["siempre ofrece enviar confirmación por correo"],
    },
  });

  const guardrailsIndex = result.indexOf("REGLAS ESTRICTAS");
  const honestyIndex = result.indexOf(TOOL_HONESTY_HEADING);

  assert.ok(guardrailsIndex >= 0, "expected the guardrails block to be present");
  assert.ok(honestyIndex >= 0, "expected the tool-honesty note to be present");
  assert.ok(
    honestyIndex > guardrailsIndex,
    "expected the tool-honesty note to come after the guardrails block, so a workspace rule can't override it",
  );
});

test("the automatic follow-up section only travels on follow-up turns", () => {
  const promptBase =
    'Vende.\r\n\r\n7. PEDIDO\r\nPide datos.\r\n\r\n8. SEGUIMIENTO (solo con un "Aviso interno del sistema")\r\nEscribe un mensaje corto.\r\n\r\n9. PAGOS\r\nAl recibir.';
  const parts = { nowContext: "now", bizContext: "biz", promptBase };
  const chat = buildSystemPrompt(parts);
  assert.ok(!chat.includes("Escribe un mensaje corto."));
  assert.ok(chat.includes("Pide datos.") && chat.includes("9. PAGOS"));
  assert.ok(buildSystemPrompt({ ...parts, followUp: true }).includes("Escribe un mensaje corto."));
});

test("a SEGUIMIENTO section about tracking orders stays in the chat", () => {
  const promptBase = "Vende.\n\n2. SEGUIMIENTO DE PEDIDOS\nPide el número de guía.";
  const chat = buildSystemPrompt({ nowContext: "now", bizContext: "biz", promptBase });
  assert.ok(chat.includes("Pide el número de guía."));
});
