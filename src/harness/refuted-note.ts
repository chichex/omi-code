// Nota legible en el PR de lo que el corrector post-PR refutó en una ronda. Puro: lo publica el host, que antes busca el
// marcador. El texto del hallazgo (de un reviewer), el motivo (del corrector) y hasta el id son datos no confiables: pasan
// por prose()/text() de markdown.ts, así en GitHub nada queda activo (links, menciones, HTML) ni imita un marcador de OMI.
import type { EnabledLifecycle } from "./lifecycle-state-schema.ts";
import { code, prose, text } from "./markdown.ts";
import { shorten } from "./words.ts";
import { roundNumber } from "./correction-findings.ts";

/** El marcador identifica la ronda, solo en la primera línea: la misma nota no se escribe dos veces. omiAuthored lo
 * reconoce por el prefijo omi-development:, así que la Review por GitHub nunca la toma como hallazgo.
 * Ej.: «<!-- omi-development:refuted id=correction:3f2a… -->». */
export const REFUTED_MARKER = /^<!-- omi-development:refuted id=([A-Za-z0-9:._-]+) -->/;
// Topes en una línea: el texto del hallazgo ya está completo en el PR o en la Review; el motivo es lo nuevo.
const MAX_FINDING = 300, MAX_REASON = 600;
/** Ítems visibles, como el comentario de cada Review (review-comment.ts); el resto se cuenta con «y N más». El presupuesto
 * en bytes cubre el peor caso del escape (un «<» se publica como «&lt;»): GitHub rechaza un comentario de más de 65.536. */
const MAX_ITEMS = 20, MAX_BYTES = 48_000;
export interface RefutedNote { number: number; body: string }
// Un id real (review:<uuid>:F1) va como código. Uno con otra cosa (un «<!--», backticks, saltos) va escapado, en una línea.
const SAFE_ID = /^[A-Za-z0-9:._-]{1,256}$/;
const idLabel = (id: string) => SAFE_ID.test(id) ? code(id) : text(shorten(id, 256));
const STATES = { "human-required": "**espera a una persona**", deferred: "diferido" } as const;
type Round = NonNullable<EnabledLifecycle["corrections"]>[number];
/** Un hallazgo refutado en la ronda, con cómo quedó en el ledger (`status`: null sin disposición). Texto y motivo crudos:
 * quien los muestra los escapa (la nota) o los deja en una línea (/omi-progress). */
export interface RefutedRow { id: string; severity: string; status: "human-required" | "deferred" | null; text: string; reason: string }
export function refutedRows(s: EnabledLifecycle, round: Round): RefutedRow[] {
 const disposedOn = "newSubjectId" in round ? round.newSubjectId : undefined;
 return (round.declared ?? []).filter(d => d.disposition === "refuted").map(d => {
  const ref = round.findings.find(f => f.id === d.id), finding = s.ledger.find(f => f.id === d.id), observation = ref && finding?.observations[ref.sequence - 1];
  const status = finding?.dispositions.findLast(x => x.subjectId === disposedOn)?.status;
  return { id: d.id, severity: observation?.severity ?? "unknown", status: status === "human-required" || status === "deferred" ? status : null, text: observation?.text ?? "", reason: d.reason ?? "" };
 });
}

/** La nota de la ronda `operationId`, o null si no refutó nada. Cada refutado dice cómo quedó en el ledger (diferido o
 * espera a una persona), nunca más que eso. Ej.:
 * «**Hallazgos refutados · ronda 2** · El corrector de OMI no corrigió este hallazgo: dice que no aplica. …
 * - `review:1:F2` · medium · diferido: Validar el null
 *   **Motivo del corrector:** `app.ts:3` ya valida». */
export function refutedNote(s: EnabledLifecycle, operationId: string): RefutedNote | null {
 const round = s.corrections?.find(r => r.operationId === operationId), subject = s.subjects.find(x => x.id === round?.subjectId);
 const refuted = round ? refutedRows(s, round) : [];
 if (!round || !subject || !refuted.length) return null;
 const rows = refuted.map(r => ({ held: r.status === "human-required",
  line: `- ${idLabel(r.id)} · ${r.severity} · ${r.status ? STATES[r.status] : "sin disposición"}: ${prose(shorten(r.text, MAX_FINDING))}\n  **Motivo del corrector:** ${prose(shorten(r.reason, MAX_REASON))}` }));
 const held = rows.filter(r => r.held).length, which = refuted.length === 1 ? "este hallazgo: dice que no aplica" : `estos ${refuted.length} hallazgos: dice que no aplican`;
 const heldLine = !held ? "" : held === 1 ? " Uno espera a una persona." : ` ${held} esperan a una persona.`;
 const head = [`<!-- omi-development:refuted id=${operationId} -->`, `**Hallazgos refutados · ronda ${roundNumber(s, round)}** · El corrector de OMI no corrigió ${which}. No cuentan como corregidos.${heldLine}`, ""];
 const shown: string[] = []; let bytes = Buffer.byteLength(head.join("\n"), "utf8");
 for (const row of rows.slice(0, MAX_ITEMS)) {
  const size = Buffer.byteLength(row.line, "utf8") + 1;
  if (bytes + size > MAX_BYTES) break;
  shown.push(row.line); bytes += size;
 }
 const hidden = rows.length - shown.length;
 return { number: subject.number, body: [...head, ...shown, ...(hidden ? ["", `y ${hidden} más`] : [])].join("\n") };
}
