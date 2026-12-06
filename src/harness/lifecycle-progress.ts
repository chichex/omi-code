// Proyección pura del lifecycle para progreso y status: rondas, presupuesto, checks, hallazgos y bloqueos.
// No ejecuta ni acredita nada; un legacy en done sigue siendo «PR draft abierto», nunca una entrega.
import type { Workflow } from "./model.ts";
import { lifecycleFindingBlocks } from "./lifecycle-state.ts";
import { roundSettled } from "./correction-round.ts";
import { currentContinuityPause } from "./continuity-pause.ts";
import { continuityPauseLine, continuityPauseText, stackUnsupportedText } from "./continuity-pause-text.ts";
import { refutedRows } from "./refuted-note.ts";
import { shorten } from "./words.ts";

const STAGES = { review: "Review", corrections: "Correcciones", ready: "Listo para merge (no es permiso)", land: "Land", ship: "Ship", paused: "Pausado", delivered: "Entregado", complete: "Terminado" } as const;
const OUTCOMES = { verified: "entrega verificada", "externally-attested": "entrega atestiguada por una persona, sin origen demostrado", "not-applicable": "Ship no aplica (elegido explícitamente)", "manual-attested": "entrega declarada a mano, sin verificar" } as const;
const minutes = (ms: number) => Math.floor(ms / 60000);
type Enabled = Extract<Extract<Workflow, { version: 2 }>["lifecycle"], { status: "enabled" }>;
/** Motivo vigente de la pausa de continuidad con su próximo paso, para el panel. Proyectarlo no reanuda nada. */
export function lifecyclePause(state: Workflow): string | undefined {
 const pause = currentContinuityPause(state); return pause && continuityPauseText(pause);
}
/** La misma pausa con su título, para /omi-work status y el contexto del agente. */
export function lifecyclePauseLine(state: Workflow): string | undefined {
 const pause = currentContinuityPause(state); return pause && continuityPauseLine(pause);
}
/** Después del merge, Review/checks/hallazgos se leen del HEAD revisado, no del sujeto integrado. */
const reviewedSubject = (s: Enabled): string | null => s.merges?.at(-1)?.subjectId ?? s.currentSubject;
const findingBlocks = (s: Enabled) => lifecycleFindingBlocks({ ...s, currentSubject: reviewedSubject(s) });
/** Bloqueos honestos del lifecycle: hallazgos sin disposición vigente y operaciones inciertas. */
export function lifecycleBlocks(state: Workflow): string[] {
 if (state.version !== 2 || state.lifecycle.status !== "enabled") return [];
 const s = state.lifecycle;
 const uncertain = s.operations.filter(o => o.status === "unknown").map(o => `${o.kind} ${o.id} incierto: observar/reconciliar, no repetir`);
 const open = s.segments.filter(x => x.mode !== "closed").map(x => `Actividad ${x.id} sin cerrar: reconciliar antes de otro efecto`);
 return [...findingBlocks(s), ...uncertain, ...open];
}
const REFUTED_STATES = { "human-required": "espera a una persona", deferred: "diferido" } as const, MAX_REFUTED = 20;
const oneLine = (value: string, max: number) => shorten(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim(), max);
/** Lo refutado de cada ronda con su motivo, en una línea por hallazgo: es donde lo ve la persona si la nota no llegó al PR.
 * Ej.: «Refutado en la ronda 1: review:…:F1 · high · espera a una persona · motivo: value.cjs ya devuelve 2». */
function refutedLines(s: Enabled): string[] {
 const rows = (s.corrections ?? []).flatMap((round, index) => refutedRows(s, round).map(r =>
  `Refutado en la ronda ${index + 1}: ${oneLine(r.id, 256)} · ${r.severity} · ${r.status ? REFUTED_STATES[r.status] : "sin disposición"} · motivo: ${oneLine(r.reason, 300)}`));
 return rows.length > MAX_REFUTED ? [...rows.slice(0, MAX_REFUTED), `Refutados: ${rows.length - MAX_REFUTED} más`] : rows;
}
export function lifecycleLines(state: Workflow): string[] {
 if (state.version !== 2 || state.lifecycle.status !== "enabled") {
  if (state.publication.status !== "opened") return [];
  // adopt rechaza un stack: el próximo paso es mergearlo en orden, el mismo que da la pausa.
  const stack = state.publication.stack, next = stack ? stackUnsupportedText(stack.length) : "Para seguir: /omi-work adopt.";
  return [`Lifecycle no habilitado: el trabajo terminó en ${stack ? "PRs" : "PR"} draft. No hubo Review, Land ni Ship verificados. ${next}`];
 }
 const s = state.lifecycle, pin = s.pins.find(p => p.accepted.blockHash === s.pinHash)?.accepted.block, subject = s.subjects.find(x => x.id === s.currentSubject);
 if (!pin) return ["Lifecycle sin configuración vigente: no se inician efectos."];
 const reviewed = reviewedSubject(s), checks = [...new Map(s.checks.filter(c => c.subjectId === reviewed).map(c => [c.externalId, c])).values()], passed = checks.filter(c => c.state === "success").length;
 const blocks = findingBlocks(s), corrected = s.ledger.length - blocks.length;
 const rounds = s.corrections ?? [], active = rounds.findLast(r => !roundSettled(r));
 const reviews = s.operations.filter(o => o.kind === "review"), lastReview = reviews.at(-1);
 const approval = s.approvals.findLast(a => a.subjectId === reviewed);
 const merge = s.merges?.at(-1);
 const lines = [
  `Lifecycle · ${STAGES[s.stage]} · PR #${subject?.number ?? state.pullRequest?.number ?? "?"}${subject ? ` · ${subject.headSha.slice(0, 12)}` : ""}`,
  pin.continuity ? `Continuidad: entry=${pin.continuity.entry} · review=${pin.continuity.review} · fix=${pin.continuity.fix} · land=${pin.continuity.land} · ship=${pin.continuity.ship}` : "Continuidad: deshabilitada (legacy: parada en draft; avance por comandos)",
  `Presupuesto: intentos ${s.budget.attemptsUsed}/${pin.budget.maxAttempts} · rondas ${s.budget.roundsUsed}/${pin.corrections.maxRounds} · activo ${minutes(s.budget.activeMilliseconds)}/${minutes(pin.budget.activeSeconds * 1000)} min · fix-forward ${s.budget.fixForwardPRsUsed}/${pin.budget.maxFixForwardPRs}`,
  `Review ${pin.review.provider.kind}: ${lastReview ? lastReview.status === "confirmed" ? lastReview.receipt.outcome === "succeeded" ? "observada" : "falló" : lastReview.status === "unknown" ? "incierta" : "en curso" : "sin correr"}${approval ? ` · opinión ${approval.state}` : ""}`,
  `Checks del SHA actual: ${checks.length ? `${passed}/${checks.length} OK` : "sin checks observados"}`,
  `Hallazgos: ${blocks.length} pendiente(s) · ${corrected} con disposición vigente`,
  ...refutedLines(s),
  ...(active ? [`Corrección en curso: ronda ${rounds.indexOf(active) + 1} · ${active.status}`] : []),
  ...(merge ? [`Merge observado ${merge.mergeSha.slice(0, 12)}: integrado, no entregado por sí solo`] : []),
  ...(pin.ship.status === "configured" ? pin.ship.targets.map(t => { const d = s.deliveries?.findLast(x => x.targetId === t.id && x.subjectId === s.currentSubject); return `Ship ${t.id}: ${d ? d.result.state : merge ? "sin verificar" : "espera el merge"}`; }) : [`Ship: ${pin.ship.status === "unconfigured" ? "sin configurar (/omi-foundations)" : pin.ship.status}`]),
  ...(s.completion ? [`Resultado: ${OUTCOMES[s.completion.outcome]}`] : []),
  ...lifecycleBlocks(state).map(b => `Bloqueo: ${b}`),
 ];
 return lines.map(line => line.slice(0, 1000));
}
/** Una línea para paneles bajos y angostos: primero lo que bloquea, para no aparentar avance. */
export function lifecycleSummary(state: Workflow): string | undefined {
 if (state.version !== 2 || state.lifecycle.status !== "enabled") return state.publication.status === "opened" ? "Sin Review/Land/Ship" : undefined;
 const s = state.lifecycle, pin = s.pins.find(p => p.accepted.blockHash === s.pinHash)?.accepted.block; if (!pin) return undefined;
 return `Hallazgos ${findingBlocks(s).length} · rondas ${s.budget.roundsUsed}/${pin.corrections.maxRounds} · intentos ${s.budget.attemptsUsed}/${pin.budget.maxAttempts}`;
}
