// A reply with a line holding only "---" goes out as separate WhatsApp messages.

const SEPARATOR = /\n[ \t]*---[ \t]*(?=\n|$)/;
const MAX_PARTS = 3;

export function splitReply(text: string): string[] {
  const parts = text
    .split(SEPARATOR)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return [text];
  if (parts.length <= MAX_PARTS) return parts;
  // Never more than MAX_PARTS bubbles: the rest stays together in the last one.
  return [...parts.slice(0, MAX_PARTS - 1), parts.slice(MAX_PARTS - 1).join("\n\n")];
}


// What the agent says when it is passing the customer to a person. If the text
// says it but handoff_human never ran, the conversation must still go to the
// person: the agent can't keep chatting after promising someone will attend.
const PROMISES_HUMAN = [
  /\bte (paso|pase|pasamos|pasare|voy a pasar) con\b/,
  /\bte atiende(n)? (un|una|alguien)\b/,
  /\b(asesor|asesora|persona del equipo) (te|lo|la) (va a )?(atender|atiende|acompan|contact|escrib|comunic)/,
  /\b(una persona|alguien) del equipo (te|lo|la) (va a )?(atender|atiende|contact|escrib)/,
  // "necesito pasar tu pregunta al equipo", "voy a consultarlo con un asesor"
  /\b(pasar|paso|pase|derivar|derivo|consultar|consulto|trasladar|traslado|escalar)\b.{0,30}\b(al equipo|con el equipo|a un asesor|con un asesor|a una persona|con una persona|con ellos)\b/,
];

export function promisesHuman(text: string): boolean {
  const flat = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return PROMISES_HUMAN.some((re) => re.test(flat));
}
