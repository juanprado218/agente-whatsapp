import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCoverage, parseCoverage, selectCoverage } from "./coverage-context.ts";

const table = parseCoverage([
  [
    "- **ESPECIAL / ORIENTE:** solo los días indicados.",
    "| Ciudad | Provincia | Días de entrega | Trayecto |",
    "|---|---|---|---|",
    "| QUITO | PICHINCHA | Lunes a Viernes | PRINCIPAL |",
    "| MUEY | SANTA ELENA | Lunes a Viernes | ESPECIAL |",
    "| GENERAL VILLAMIL (PLAYAS) | GUAYAS | Lunes a Viernes | ESPECIAL |",
    "| OÑA | AZUAY | 72 horas | ESPECIAL |",
  ].join("\n"),
]);
const hits = [
  { document_title: "Cobertura LAAR 2" },
  { document_title: "Preguntas frecuentes" },
];
const asked = [{ role: "assistant", content: "¿En qué ciudad te encuentras?" }];

test("a named locality sends only its row, without the search chunks", () => {
  const out = applyCoverage(table, hits, "Estoy en Muey", []);
  assert.match(out.block, /MUEY/);
  assert.doesNotMatch(out.block, /QUITO/);
  assert.match(out.block, /ESPECIAL \/ ORIENTE/);
  assert.deepEqual(out.results, [{ document_title: "Preguntas frecuentes" }]);
});

test("accents and the name in parentheses still match", () => {
  assert.equal(selectCoverage(table, "playas", asked).kind, "rows");
  assert.equal(selectCoverage(table, "vivo en Oña", []).kind, "rows");
});

test("a turn that isn't about location sends no coverage", () => {
  for (const message of ["Hola", "Cuánto cuesta el lobo?", "Quiero comprar el zorro"]) {
    const out = applyCoverage(table, hits, message, []);
    assert.equal(out.block, "", message);
    assert.deepEqual(out.results, [{ document_title: "Preguntas frecuentes" }], message);
  }
});

test("an unmatched place keeps the semantic search results", () => {
  for (const [message, history] of [
    ["Quitoo", asked],
    ["Hacen envíos a Narnia?", []],
    ["soy de Narnia", []],
  ] as const) {
    const out = applyCoverage(table, hits, message, [...history]);
    assert.deepEqual(out.results, hits, message);
    assert.equal(out.block, "", message);
  }
});

test("a later shipping question reuses the place the customer already gave", () => {
  const history = [
    { role: "user", content: "Quito" },
    { role: "assistant", content: "Sí llegamos." },
  ];
  assert.match(applyCoverage(table, hits, "cuánto demora el envío?", history).block, /QUITO/);
  assert.equal(applyCoverage(table, hits, "gracias", history).block, "");
});

test("without coverage tables nothing changes", () => {
  const out = applyCoverage(parseCoverage([]), hits, "Hola", []);
  assert.deepEqual(out, { results: hits, block: "" });
});
