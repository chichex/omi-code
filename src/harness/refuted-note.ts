// Nota legible en el PR de lo que el corrector post-PR refutó en una ronda. Puro: quien la publica busca antes el marcador.
// El texto del hallazgo (de un reviewer) y el motivo (del corrector) son datos: pasan por text() y en GitHub nada queda activo.
import type { WorkflowV2 } from "./model.ts";
import { code, text } from "./markdown.ts";
import { clipWords, refutedNeedsPerson, roundNumber } from "./correction-findings.ts";

/** El marcador identifica la ronda: la misma nota no se escribe dos veces. omiAuthored lo reconoce, así que la Review por
 * GitHub nunca la toma como hallazgo. Ej.: «<!-- omi-development:refuted id=correction:3f2a… -->». */
export const refutedMarker = (operationId: string): string => `<!-- omi-development:refuted id=${operationId} -->`;
export const REFUTED_MARKER = /^<!-- omi-development:refuted id=(\S+) -->/;
const oneLine = (value: string, max: number) => clipWords(value.replace(/\s+/g, " "), max);
/** El cuerpo del comentario, o undefined si la ronda no refutó nada. Ej.:
 * «**Hallazgos refutados · ronda 2** · … \n- `review:1:F2` · medium · diferido: Validar el null…\n  **Motivo del corrector:** app.ts:3 ya valida». */
export function refutedNote(state: WorkflowV2, operationId: string): string | undefined {
 if (state.lifecycle.status !== "enabled") return undefined;
 const s = state.lifecycle, round = s.corrections?.find(r => r.operationId === operationId);
 const refuted = round?.declared?.filter(d => d.disposition === "refuted") ?? [];
 if (!round || !refuted.length) return undefined;
 let held = 0;
 const items = refuted.map(d => {
  const ref = round.findings.find(f => f.id === d.id), observation = ref && s.ledger.find(f => f.id === d.id)?.observations[ref.sequence - 1];
  const severity = observation?.severity ?? "unknown", person = refutedNeedsPerson(severity);
  if (person) held++;
  return `- ${code(d.id)} · ${severity} · ${person ? "**espera a una persona y frena Land**" : "diferido"}: ${text(oneLine(observation?.text ?? "", 300))}\n  **Motivo del corrector:** ${text(oneLine(d.reason ?? "", 600))}`;
 });
 const heldLine = held ? ` ${held === 1 ? "Uno es critical o no tiene severidad: lo decide una persona y frena Land" : `${held} son critical o no tienen severidad: los decide una persona y frenan Land`}.` : "";
 return [refutedMarker(operationId), `**Hallazgos refutados · ronda ${roundNumber(s, round)}** · El corrector de OMI no corrigió ${refuted.length === 1 ? "este hallazgo: dice que no aplica" : `estos ${refuted.length} hallazgos: dice que no aplican`}. No cuentan como corregidos: quedan anotados acá.${heldLine}`, "", ...items].join("\n");
}
