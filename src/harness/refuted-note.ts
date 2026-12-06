// Nota legible en el PR de lo que el corrector post-PR refutó en una ronda. Puro: lo publica el host, que antes busca el
// marcador. El texto del hallazgo (de un reviewer) y el motivo (del corrector) son datos no confiables: pasan por prose()
// de markdown.ts, así en GitHub nada queda activo (links, menciones, HTML) y su `código` entre backticks se ve como código.
import type { EnabledLifecycle } from "./lifecycle-state-schema.ts";
import { code, prose } from "./markdown.ts";
import { shorten } from "./words.ts";
import { refutedNeedsPerson, roundNumber } from "./correction-findings.ts";

/** El marcador identifica la ronda, solo en la primera línea: la misma nota no se escribe dos veces. omiAuthored lo
 * reconoce por el prefijo omi-development:, así que la Review por GitHub nunca la toma como hallazgo.
 * Ej.: «<!-- omi-development:refuted id=correction:3f2a… -->». */
export const REFUTED_MARKER = /^<!-- omi-development:refuted id=([A-Za-z0-9:._-]+) -->/;
// Topes en una línea: el texto del hallazgo ya está completo en el PR o en la Review; el motivo es lo nuevo.
const MAX_FINDING = 300, MAX_REASON = 600;
export interface RefutedNote { number: number; body: string }

/** La nota de la ronda `operationId`, o null si no refutó nada. Ej.:
 * «**Hallazgos refutados · ronda 2** · El corrector de OMI no corrigió este hallazgo: dice que no aplica. …
 * - `review:1:F2` · medium · diferido: Validar el null
 *   **Motivo del corrector:** `app.ts:3` ya valida». */
export function refutedNote(s: EnabledLifecycle, operationId: string): RefutedNote | null {
 const round = s.corrections?.find(r => r.operationId === operationId), subject = s.subjects.find(x => x.id === round?.subjectId);
 const refuted = round?.declared?.filter(d => d.disposition === "refuted") ?? [];
 if (!round || !subject || !refuted.length) return null;
 let held = 0;
 const items = refuted.map(d => {
  const ref = round.findings.find(f => f.id === d.id), observation = ref && s.ledger.find(f => f.id === d.id)?.observations[ref.sequence - 1];
  const severity = observation?.severity ?? "unknown", person = refutedNeedsPerson(severity);
  if (person) held++;
  return `- ${code(d.id)} · ${severity} · ${person ? "**espera a una persona y frena Land**" : "diferido"}: ${prose(shorten(observation?.text ?? "", MAX_FINDING))}\n  **Motivo del corrector:** ${prose(shorten(d.reason ?? "", MAX_REASON))}`;
 });
 const which = refuted.length === 1 ? "este hallazgo: dice que no aplica" : `estos ${refuted.length} hallazgos: dice que no aplican`;
 const heldLine = !held ? "" : held === 1 ? " Uno es critical o no tiene severidad: lo decide una persona y frena Land." : ` ${held} son critical o no tienen severidad: los decide una persona y frenan Land.`;
 return { number: subject.number, body: [`<!-- omi-development:refuted id=${operationId} -->`, `**Hallazgos refutados · ronda ${roundNumber(s, round)}** · El corrector de OMI no corrigió ${which}. No cuentan como corregidos: quedan anotados acá.${heldLine}`, "", ...items].join("\n") };
}
