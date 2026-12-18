// ──────────────────────────────────────────────────────────────────────────────
// Reglas del seguimiento automático (funciones puras, sin base de datos).
//
// Cuando el cliente deja de responder a la IA, se le escribe como máximo dos
// veces, siempre dentro de la ventana de 24 h que abrió su último mensaje:
//   1.º  3 h después del último mensaje de la IA.
//   2.º  20 h después del último mensaje del cliente (y 3 h después del 1.º).
// Nunca de noche (21:00 a 08:00 en la zona del negocio), y nunca si después del
// último mensaje del cliente escribió alguien que no es la IA (una persona del
// equipo, un aviso del sistema, una plantilla): esa conversación ya no es de la IA.
//
// Cada intento queda como una fila con `meta.follow_up` (1 o 2): el mensaje
// enviado o, si la IA decidió no escribir, una nota interna con
// `meta.follow_up_stop`, que cierra el seguimiento de esa conversación.
// ──────────────────────────────────────────────────────────────────────────────

const HOUR = 60 * 60 * 1000;

export const FIRST_FOLLOW_UP_AFTER_MS = 3 * HOUR;
export const SECOND_FOLLOW_UP_AFTER_INBOUND_MS = 20 * HOUR;
export const MIN_GAP_BETWEEN_FOLLOW_UPS_MS = 3 * HOUR;
/** El último envío tiene que salir con margen antes de que cierre la ventana. */
export const WINDOW_MS = 24 * HOUR;
export const WINDOW_MARGIN_MS = 30 * 60 * 1000;
export const MAX_FOLLOW_UPS = 2;

/** Horario en que sí se escribe, en la zona del negocio: de 08:00 a 20:59. */
export const SEND_FROM_HOUR = 8;
export const SEND_UNTIL_HOUR = 21;

export interface FollowUpRow {
  direction: "in" | "out";
  type: string;
  created_at: string;
  status: string | null;
  sender_user_id: string | null;
  meta: Record<string, unknown> | null;
}

function followUpNumber(row: FollowUpRow): number | null {
  const n = row.meta?.follow_up;
  return typeof n === "number" ? n : null;
}

/** Un mensaje que escribió la IA en una respuesta normal (no una persona ni el sistema). */
function isAgentReply(row: FollowUpRow): boolean {
  const meta = row.meta ?? {};
  return (
    row.direction === "out" &&
    typeof meta.batch_id === "string" &&
    row.sender_user_id === null &&
    meta.origin !== "business_app" &&
    meta.internal !== true
  );
}

/**
 * Qué seguimiento toca ahora (1 o 2), o null si ninguno.
 * `rows` en orden cronológico; deben incluir el último mensaje del cliente.
 */
export function nextFollowUp(rows: FollowUpRow[], now: Date): 1 | 2 | null {
  let lastIn = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].direction === "in") {
      lastIn = i;
      break;
    }
  }
  if (lastIn < 0) return null;

  const lastInAt = new Date(rows[lastIn].created_at).getTime();
  const nowMs = now.getTime();
  if (nowMs >= lastInAt + WINDOW_MS - WINDOW_MARGIN_MS) return null;

  let agentReplies = 0;
  let followUps = 0;
  let lastOutAt = 0;
  for (const row of rows.slice(lastIn + 1)) {
    const n = followUpNumber(row);
    if (n !== null) {
      if (row.meta?.follow_up_stop === true) return null;
      followUps++;
      lastOutAt = Math.max(lastOutAt, new Date(row.created_at).getTime());
      continue;
    }
    // Notas internas y envíos fallidos: el cliente no los vio.
    if (row.meta?.internal === true || row.status === "failed") continue;
    if (!isAgentReply(row)) return null;
    agentReplies++;
    lastOutAt = Math.max(lastOutAt, new Date(row.created_at).getTime());
  }

  // Solo se retoma una conversación en la que la IA fue la última en hablar.
  if (agentReplies === 0) return null;
  if (followUps >= MAX_FOLLOW_UPS) return null;

  const sinceOut = nowMs - lastOutAt;
  if (followUps === 0) {
    return sinceOut >= FIRST_FOLLOW_UP_AFTER_MS ? 1 : null;
  }
  const sinceIn = nowMs - lastInAt;
  return sinceIn >= SECOND_FOLLOW_UP_AFTER_INBOUND_MS &&
    sinceOut >= MIN_GAP_BETWEEN_FOLLOW_UPS_MS
    ? 2
    : null;
}

/** Hora local (0-23) en la zona dada. */
export function localHour(now: Date, timeZone: string): number {
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  }).format(now);
  return Number(hour) % 24;
}

/** true entre las 08:00 y las 20:59 de la zona del negocio. */
export function isSendingHour(now: Date, timeZone: string): boolean {
  const h = localHour(now, timeZone);
  return h >= SEND_FROM_HOUR && h < SEND_UNTIL_HOUR;
}

export const NO_SEND_MARKER = "NO_ENVIAR";

/** Instrucción interna que recibe la IA para escribir el seguimiento. */
export function followUpInstruction(n: 1 | 2, hoursSilent: number): string {
  return (
    `[Aviso interno del sistema, no lo escribió el cliente] El cliente no responde desde hace ` +
    `${Math.max(1, Math.round(hoursSilent))} horas. Escribe ahora el SEGUIMIENTO ${n} ` +
    `según la sección SEGUIMIENTO de tus instrucciones: un solo mensaje corto. ` +
    `Si según esa sección no corresponde escribirle, responde exactamente ${NO_SEND_MARKER}.`
  );
}

/**
 * Limpia el texto de la IA. null = no se envía (pidió no enviar, vino vacío o
 * demasiado largo para ser un seguimiento).
 */
export function cleanFollowUpText(raw: string): string | null {
  const text = raw
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "---")
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text || text.includes(NO_SEND_MARKER)) return null;
  // La IA explicando su tarea en vez de escribirle al cliente.
  if (/seguimiento|aviso interno|instrucci[oó]n/i.test(text)) return null;
  if (text.length > 600) return null;
  return text;
}
