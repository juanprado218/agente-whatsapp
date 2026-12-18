import assert from "node:assert/strict";
import { test } from "node:test";
import { promisesHuman, splitReply } from "./reply-parts.ts";

test("a --- line separates the messages", () => {
  assert.deepEqual(splitReply("Precios\n1 por $35\n---\nAdemás incluye:\n- Caja"), [
    "Precios\n1 por $35",
    "Además incluye:\n- Caja",
  ]);
});

test("without the separator the text is left as it is", () => {
  for (const text of ["¡Hola! ", "uno --- dos", "- item\n- otro", "texto\n---"]) {
    assert.deepEqual(splitReply(text), [text]);
  }
});

test("at most three messages", () => {
  assert.deepEqual(splitReply("a\n---\nb\n---\nc\n---\nd"), ["a", "b", "c\n\nd"]);
});

test("promisesHuman: detects when the agent says a person will attend", () => {
  for (const text of [
    "Gracias por escribirnos 😊 En un momento te atiende un asesor; el equipo atiende de 09:00 a 22:00.",
    "Tu pedido está confirmado.\nEn un momento te atiende un asesor.",
    "El equipo te da un precio. ¿Te paso con ellos?",
    "Ahí haces tu pedido y un asesor te acompañará para gestionarlo.",
    "Perfecto, una persona del equipo te va a atender ya mismo.",
    "Para un tamaño especial necesito pasar tu pregunta al equipo, ya que hacen cotizaciones.",
  ]) {
    assert.equal(promisesHuman(text), true, text);
  }
});

test("promisesHuman: ordinary information is not a handoff", () => {
  for (const text of [
    "Sí, se emite factura. El asesor te pide los datos cuando hagas tu pedido.",
    "El equipo coordina contigo el día, hora y ubicación exacta.",
    "Con cualquier rompecabezas puedes agregar la base por $5. El asesor lo agrega a tu pedido.",
    "El Oso Andino tiene 197 piezas y mide 34 x 27 cm.",
    "¿Te gustaría agregarlo a tu pedido?",
  ]) {
    assert.equal(promisesHuman(text), false, text);
  }
});
