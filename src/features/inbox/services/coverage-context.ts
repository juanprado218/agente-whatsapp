// Delivery coverage on demand: KB documents titled "Cobertura…" hold tables of
// localities. Instead of sending random chunks of them on every turn, send only
// the rows for the places the customer named, and nothing when the turn isn't
// about location. A workspace without such tables behaves as before.

import { createClient as createSbClient } from "@supabase/supabase-js";

const MAX_ROWS = 8;

export interface CoverageTable {
  /** Reading notes that precede the table ("- **ESPECIAL:** …"). */
  notes: string[];
  header: string;
  rows: { names: string[]; line: string }[];
}

export interface CoverageTurn {
  role: string;
  content: string;
}

export interface KbHit {
  document_title: string;
}

function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function isCoverageDoc(title: string): boolean {
  return normalize(title).startsWith("cobertura");
}

export function parseCoverage(contents: string[]): CoverageTable {
  const table: CoverageTable = { notes: [], header: "", rows: [] };
  for (const content of contents) {
    for (const raw of content.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("- **")) table.notes.push(line);
      if (!line.startsWith("|") || /^\|[\s:|-]+$/.test(line)) continue;
      const first = line.split("|")[1]?.trim() ?? "";
      if (normalize(first) === "ciudad") {
        table.header = line;
        continue;
      }
      // "GENERAL VILLAMIL (PLAYAS)" answers to both names.
      const names = first
        .split(/[()]/)
        .map(normalize)
        .filter((n) => n.length >= 3);
      if (names.length > 0) table.rows.push({ names, line });
    }
  }
  return table;
}

function matchRows(table: CoverageTable, text: string): string[] {
  const haystack = ` ${normalize(text)} `;
  return table.rows
    .filter((r) => r.names.some((n) => haystack.includes(` ${n} `)))
    .map((r) => r.line);
}

const ASKED_LOCATION = /\b(ciudad|localidad|parroquia|canton|donde te encuentras|desde donde)\b/;
const STATES_LOCATION = [
  /\b(vivo|estoy|soy|resido|me encuentro) (en|de|por)\b/,
  /\b(envi|entreg|lleg|mand|despach|cobertura)\w*\b.{0,30}\b(a|en|para|hasta)\b/,
];
const ABOUT_SHIPPING =
  /\b(envi|entreg|llega|cobertura|contra ?entrega|courier|laar|servientrega|demora|domicilio|ciudad)/;

/**
 * What coverage information this turn needs:
 * - rows: the exact rows for the places named.
 * - search: the turn is about a place we couldn't match (typo, partial name,
 *   not covered), so keep the semantic search results.
 * - none: the turn isn't about location.
 */
export function selectCoverage(
  table: CoverageTable,
  message: string,
  history: CoverageTurn[],
): { kind: "rows"; lines: string[] } | { kind: "search" } | { kind: "none" } {
  const text = normalize(message);
  const earlier = history
    .filter((t) => t.role === "user")
    .flatMap((t) => matchRows(table, t.content));
  const rows = (lines: string[]) => ({
    kind: "rows" as const,
    lines: [...new Set(lines)].slice(0, MAX_ROWS),
  });

  const now = matchRows(table, message);
  if (now.length > 0) return rows(now);

  const lastReply = [...history].reverse().find((t) => t.role === "assistant");
  const answeringWhere =
    !!lastReply && ASKED_LOCATION.test(normalize(lastReply.content));
  if (answeringWhere || STATES_LOCATION.some((re) => re.test(text))) {
    return { kind: "search" };
  }

  if (ABOUT_SHIPPING.test(text) && earlier.length > 0) return rows(earlier);
  return { kind: "none" };
}

/**
 * Applies the selection to this turn's KB search results. Documents that are
 * not coverage tables always pass through.
 */
export function applyCoverage<T extends KbHit>(
  table: CoverageTable,
  results: T[],
  message: string,
  history: CoverageTurn[],
): { results: T[]; block: string } {
  if (table.rows.length === 0) return { results, block: "" };

  const selection = selectCoverage(table, message, history);
  if (selection.kind === "search") return { results, block: "" };

  const others = results.filter((r) => !isCoverageDoc(r.document_title));
  if (selection.kind === "none") return { results: others, block: "" };

  const block = [
    "## Cobertura contra entrega",
    "Filas de la lista de cobertura contra entrega que coinciden con lo que escribió el cliente (úsalas solo si habla de dónde está o de su envío).",
    ...table.notes,
    "",
    table.header,
    ...selection.lines,
  ].join("\n");
  return { results: others, block };
}

/** The workspace's coverage tables. Any failure yields none: same as before. */
export async function loadCoverage(workspaceId: string): Promise<CoverageTable> {
  try {
    const supabase = createSbClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
    const { data, error } = await supabase
      .from("kb_documents")
      .select("content")
      .eq("workspace_id", workspaceId)
      .ilike("title", "Cobertura%")
      .order("title");
    if (error) throw new Error(error.message);
    return parseCoverage((data ?? []).map((d) => String(d.content ?? "")));
  } catch (err) {
    console.warn("[coverage-context] could not load coverage tables:", {
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return parseCoverage([]);
  }
}
