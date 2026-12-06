// Selector puro de continuidad. El host conserva coordinación, autorización y guardrails de cada efecto.
import type { Workflow } from "./model.ts";
import type { LifecycleConfig, LifecycleContinuity, ContinuityMode } from "./lifecycle-schema.ts";
import type { EnabledLifecycle, LifecycleState } from "./lifecycle-state-schema.ts";
import type { SelectedPause } from "./continuity-pause.ts";
import { stageOfOperation, unsettledOperation } from "./lifecycle-unsettled.ts";
import { decidesAlone, keepsGoing, LEGACY_RULES, operationRetries, retriesUnreadable, type ProcessRules } from "./process-rules.ts";
import { closedWithoutCommit } from "./correction-round.ts";

export type ContinuityStage = keyof LifecycleContinuity;
/** push publica la corrección ya verificada en el mismo PR; fix abre o confirma una ronda. Ambas son de la etapa fix. */
export type ContinuityAction = "adopt" | "review" | "fix" | "push" | "land" | "ship";
export type ContinuitySelection =
 // doubt: la acción la eligió Dudas = decidir solo ante un hallazgo que pedía una persona (#115).
 | { kind: "action"; action: ContinuityAction; stage: ContinuityStage; mode: Exclude<ContinuityMode, "manual">; doubt?: "human-required" }
 // Al rendirse = seguir (#115): el host deja los hallazgos pendientes anotados para después y la cadena sigue hacia Land.
 // review-failed: la Review no corrió y no quedan intentos; el host lo anota y Land sigue sin Review.
 | { kind: "give-up"; reason: "rounds-exhausted" | "budget-exhausted" | "review-failed"; stage: ContinuityStage }
 // Acción incierta que no se pudo leer y Acción incierta = repetir (#115): el host la da por fallida y Intentos la repite.
 | { kind: "assume-failed"; operationId: string; stage: ContinuityStage }
 | { kind: "pause"; reason: SelectedPause; stage?: ContinuityStage }
 | { kind: "yield"; reason: "correction-model" }
 | { kind: "complete" };
export interface ContinuityInput {
 workflow: Pick<Workflow, "phase" | "status" | "blockedReason" | "publication"> & { lifecycle?: LifecycleState };
 /** Config aceptada para entrada. Con lifecycle habilitado manda su pin vigente, no esta copia. */
 config: LifecycleConfig | null;
 /** Sólo el host que acaba de confirmar publicación puede emitir publication-confirmed. Restaurar no llama al selector. */
 trigger: "publication-confirmed" | "advance";
 /** Hechos ya ingeridos por el host, incluso Review vacía. Un recibo solo no acredita la ingesta.
  * Efímero: restaurar una sesión no recrea esta señal. No es aprobación de Land. */
 reviewObserved: { operationId: string; subjectId: string } | null;
 /** Dudas, Al rendirse e Intentos de Foundations (#115). Sin ellas, lo de siempre: frenar. */
 rules?: ProcessRules | undefined;
}
const pause = (reason: SelectedPause): ContinuitySelection => ({ kind: "pause", reason });
/** No materializa ni muta la configuración legacy. */
export function effectiveLifecycleContinuity(config: LifecycleConfig): LifecycleContinuity {
 return config.continuity ? { ...config.continuity } : { entry: "manual", review: "manual", fix: "manual", land: "manual", ship: "manual" };
}
function offer(config: LifecycleConfig, stage: ContinuityStage, action: ContinuityAction): ContinuitySelection {
 const mode = effectiveLifecycleContinuity(config)[stage];
 return mode === "manual" ? { kind: "pause", reason: "manual", stage } : { kind: "action", action, stage, mode };
}
function observedReview(s: EnabledLifecycle, observed: ContinuityInput["reviewObserved"]): boolean {
 if (!observed || observed.subjectId !== s.currentSubject) return false;
 const op = s.operations.findLast(o => o.kind === "review" && o.subjectId === s.currentSubject);
 return !!op && op.id === observed.operationId && op.status === "confirmed" && op.receipt.outcome === "succeeded"
  && op.receipt.verifiedSubjectId === s.currentSubject;
}
type Finding = EnabledLifecycle["ledger"][number];
/** La última disposición, sólo si es del HEAD actual y de la última observación del hallazgo. */
function currentDisposition(s: EnabledLifecycle, f: Finding): Finding["dispositions"][number] | undefined {
 const observation = f.observations.at(-1), disposition = f.dispositions.at(-1);
 return disposition?.subjectId === s.currentSubject && disposition.observationHash === observation?.hash
  && disposition.observationSequence === f.observations.length ? disposition : undefined;
}
const settled = (s: EnabledLifecycle, f: Finding) => ["corrected", "refuted-with-evidence", "deferred"].includes(currentDisposition(s, f)?.status ?? "");
/** Un hallazgo crítico entre los que quedan: con «seguir, salvo un blocker de security» frena. Post-PR los hallazgos no traen
 * clase de seguridad: se toma la severidad crítica como su blocker. */
const blockerLeft = (s: EnabledLifecycle) => s.ledger.some(f => !settled(s, f) && f.observations.at(-1)?.severity === "critical");
/** Sin rondas o sin presupuesto: Al rendirse decide si frena o sigue hacia Land con los hallazgos anotados. */
function giveUp(s: EnabledLifecycle, rules: ProcessRules, reason: "rounds-exhausted" | "budget-exhausted"): ContinuitySelection {
 return keepsGoing(rules, blockerLeft(s)) ? { kind: "give-up", reason, stage: "land" } : pause(reason);
}
/** Intentos (#115): una operación que falló de forma confirmada se repite mientras queden reintentos. */
function retryChain(s: EnabledLifecycle, op: EnabledLifecycle["operations"][number]): number {
 let count = 0, current: typeof op | undefined = op;
 while (current?.retryOf && count <= 100) { count++; current = s.operations.find(o => o.id === current?.retryOf); }
 return count;
}
const RETRY_ACTION = { review: ["review", "review"], correction: ["fix", "fix"], push: ["push", "fix"], ready: ["land", "land"], land: ["land", "land"], ship: ["ship", "ship"] } as const;
/** Acción incierta (#115). Con frenar, la pausa de siempre. Con repetir: pendiente, se reconcilia leyéndola con el comando de su
 * etapa (no la repite); desconocida (ya no se pudo leer), se da por fallida mientras queden Intentos. Ship no reconcilia: sólo se repite. */
function uncertain(s: EnabledLifecycle, config: LifecycleConfig, rules: ProcessRules, op: EnabledLifecycle["operations"][number]): ContinuitySelection {
 const stage = stageOfOperation(op.kind), known = op.kind in RETRY_ACTION ? RETRY_ACTION[op.kind as keyof typeof RETRY_ACTION] : undefined;
 const stop: ContinuitySelection = { kind: "pause", reason: "operation-unsettled", stage };
 if (!retriesUnreadable(rules) || !known) return stop;
 if (op.status === "unknown") return retryChain(s, op) < operationRetries(rules, config.corrections.maxRounds) ? { kind: "assume-failed", operationId: op.id, stage } : stop;
 return op.kind === "ship" ? stop : offer(config, known[1], known[0]);
}
/** La configuración del pin vigente: la que rige la cadena. */
const pinned = (s: EnabledLifecycle): LifecycleConfig | undefined => s.pins.find(pin => pin.accepted.blockHash === s.pinHash)?.accepted.block;
/** La última operación falló de forma confirmada y todavía le quedan Intentos: el host la repite. */
export function retriesFailedOperation(s: EnabledLifecycle, rules: ProcessRules): boolean {
 const op = s.operations.at(-1), config = pinned(s);
 return !!op && !!config && op.status === "confirmed" && op.receipt.outcome === "failed" && op.kind in RETRY_ACTION && retryChain(s, op) < operationRetries(rules, config.corrections.maxRounds);
}
/** Las operaciones ya cerradas antes de un intento: lo que se cierre después, se cerró en ese intento. */
export const settledOperations = (s: EnabledLifecycle | undefined): ReadonlySet<string> => new Set(s?.operations.filter(o => o.status === "confirmed").map(o => o.id) ?? []);
/** El intento cerró como fallida una operación (reservada o reconciliada en él) y le quedan Intentos: su error es ese fallo y
 * el host la repite. Un error sin operación cerrada en el intento (un no, Land no listo, el presupuesto, la red) no lo es. */
export function failedInAttempt(settledBefore: ReadonlySet<string>, after: EnabledLifecycle, rules: ProcessRules): boolean {
 const op = after.operations.at(-1);
 return !!op && !settledBefore.has(op.id) && retriesFailedOperation(after, rules);
}
const reviewSkipped = (s: EnabledLifecycle) => !!s.reviewSkips?.some(k => k.subjectId === s.currentSubject);
function retryFailed(s: EnabledLifecycle, config: LifecycleConfig, rules: ProcessRules): ContinuitySelection {
 const op = s.operations.at(-1);
 // Sin intentos, una Review que no corre sigue a Land con Al rendirse = seguir. Un merge rechazado frena siempre.
 if (op && !retriesFailedOperation(s, rules) && op.kind === "review" && keepsGoing(rules)) return { kind: "give-up", reason: "review-failed", stage: "land" };
 if (!op || !retriesFailedOperation(s, rules)) return pause("operation-failed");
 const [action, stage] = RETRY_ACTION[op.kind as keyof typeof RETRY_ACTION];
 return offer(config, stage, action);
}
/** Un hallazgo que espera a una persona porque el corrector lo refutó. OMI no decide sola volver a corregirlo: con Dudas =
 * decidir solo, eso abría otra ronda y publicaba «OMI decidió sola». Se mira el historial y no la disposición vigente: tras
 * una ronda con commit, la Review del HEAD nuevo vuelve a observarlo (un comentario de GitHub sigue ahí) y esa disposición
 * queda obsoleta. Retenido: sin resolver en el sujeto actual, y la última ronda que lo tuvo ya cerró, lo declaró refuted y
 * al cerrar lo dejó human-required (en su HEAD nuevo, sobre la observación que agrupó). Si una persona pide corregirlo
 * (/omi-work fix: una ronda nueva que lo incluye), esa pasa a ser la última y manda lo que declare. La cadena no abre esa
 * ronda: este mismo selector pausa antes. Ej.: refutado en la ronda 1 → pausa; la ronda 2 de la persona lo corrige → no. */
function refutedHeld(s: EnabledLifecycle): boolean {
 return s.ledger.some(f => {
  const round = s.corrections?.findLast(r => r.findings.some(ref => ref.id === f.id)), ref = round?.findings.find(x => x.id === f.id);
  if (settled(s, f) || !round || !ref || (round.status !== "verified" && round.status !== "pushed")) return false;
  return !!round.declared?.some(d => d.id === f.id && d.disposition === "refuted")
   && f.dispositions.some(d => d.status === "human-required" && d.subjectId === round.newSubjectId && d.observationHash === ref.hash);
 });
}
function findingStatus(s: EnabledLifecycle): "clear" | "fix" | "human" {
 if (s.ledger.some(f => currentDisposition(s, f)?.status === "human-required")) return "human";
 return s.ledger.every(f => settled(s, f)) ? "clear" : "fix";
}
/** El ejecutor puede pedir confirmación humana de hallazgos ya corregidos sin reservar ronda: sólo de los que siguen pendientes. */
function canConfirmCorrected(s: EnabledLifecycle): boolean {
 return s.evidence.some(e => e.subjectId === s.currentSubject && e.kind === "verification" && e.outcome === "pass")
  && s.ledger.some(f => !settled(s, f) && f.observations.at(-1)?.subjectId === s.currentSubject && f.dispositions.some(d => d.status === "corrected"));
}
/** Sin la Review observada en esta sesión no se encadena. El próximo paso sale de los hallazgos ya registrados, sin repetir la Review. */
function unobservedReview(s: EnabledLifecycle): ContinuitySelection {
 const findings = findingStatus(s);
 if (findings === "human") return pause("human-required");
 return { kind: "pause", reason: "review-facts-required", stage: findings === "clear" ? "land" : "fix" };
}
function reviewOrFix(input: ContinuityInput, s: EnabledLifecycle, config: LifecycleConfig): ContinuitySelection {
 const op = s.operations.findLast(o => o.kind === "review" && o.subjectId === s.currentSubject);
 if (!op) return offer(config, "review", "review");
 if (reviewSkipped(s)) return offer(config, "land", "land");
 if (!observedReview(s, input.reviewObserved)) return unobservedReview(s);
 const rules = input.rules ?? LEGACY_RULES, findings = findingStatus(s);
 // #115: un hallazgo que pide una persona es una duda; con Dudas = decidir solo se corrige (la recomendada) y se anota.
 // Después del PR la receta ya está aprobada: decidir_tras_receta también decide. Lo que el corrector refutó y espera a una
 // persona no es una duda de OMI: la decide una persona, siempre (también antes de que Al rendirse se rinda por rondas, y
 // aunque la Review de un HEAD nuevo lo haya vuelto a observar y su disposición vigente ya no sea human-required).
 if (findings === "human" && !decidesAlone(rules, true) || refutedHeld(s)) return pause("human-required");
 if (findings !== "clear") {
  const offered = offer(config, "fix", "fix"), fix = findings === "human" && offered.kind === "action" ? { ...offered, doubt: "human-required" as const } : offered;
  // En la cadena, corrections auto no abre «Ya corregidos» (fixLifecycle): sin rondas no queda acción. A mano sí los confirma.
  const confirmable = !(fix.kind === "action" && config.corrections.mode === "auto") && canConfirmCorrected(s);
  if (s.budget.roundsUsed >= config.corrections.maxRounds && !confirmable) return giveUp(s, rules, "rounds-exhausted");
  return fix;
 }
 return offer(config, "land", "land");
}
function correction(input: ContinuityInput, s: EnabledLifecycle, config: LifecycleConfig): ContinuitySelection | null {
 const round = s.corrections?.at(-1);
 // Cerrada sin commit (el corrector refutó todo): no hay nada que publicar y la cadena sigue desde los hallazgos.
 if (!round || round.status === "pushed" || closedWithoutCommit(round)) return null;
 if (round.status === "failed") return pause("correction-failed");
 if ((round.status === "coding" || round.status === "planned") && ["implement", "verify"].includes(input.workflow.phase)) {
  return { kind: "yield", reason: "correction-model" };
 }
 // La vuelta ya consumió su ronda: publicar la verificación es un push, no otra ronda.
 if (input.workflow.phase === "pr" || round.status === "verified") return offer(config, "fix", "push");
 return pause("correction-facts-required");
}
/** Selecciona UNA acción, sin efectuar I/O, reservar operaciones ni conceder permisos.
 * ask confirma continuidad; auto sólo ofrece llamar la capacidad existente con sus permisos independientes.
 * El llamador debe detener la cadena ante cancelación/rechazo/error, nunca reinterpretarlo como advance.
 */
export function selectLifecycleContinuation(input: ContinuityInput): ContinuitySelection {
 const w = input.workflow;
 if (w.status === "paused") return pause("workflow-paused");
 if (w.status === "waiting") return pause("workflow-waiting");
 if (w.blockedReason) return pause("workflow-blocked");
 const s = w.lifecycle;
 if (!s || s.status === "disabled") {
  if (w.publication.status !== "opened") return pause("publication-required");
  // El lifecycle adopta un solo PR: un stack no se adopta ni se pregunta su entrada.
  if (w.publication.stack) return { kind: "pause", reason: "stack-unsupported", stage: "entry" };
  if (input.trigger !== "publication-confirmed") return pause("entry-trigger-required");
  return input.config ? offer(input.config, "entry", "adopt") : pause("config-required");
 }
 if (s.stage === "paused") return pause("lifecycle-paused");
 if (s.stage === "complete" || s.stage === "delivered") return { kind: "complete" };
 if (!s.currentSubject || !s.subjects.some(subject => subject.id === s.currentSubject)) return pause("subject-required");
 const config = pinned(s);
 if (!config) return pause("config-required");
 const round = s.corrections?.at(-1);
 // coding guarda una reserva pending durante todo el TDD. Continuar su modelo o verificarla
 // en PR no repite el efecto; cualquier OTRA reserva, o unknown incluso propio, sí bloquea.
 const coding = round?.status === "coding" || round?.status === "planned";
 const unsettled = unsettledOperation(s);
 // La etapa del efecto sin cerrar: así la pausa nombra el comando que lo reconcilia.
 if (unsettled) return uncertain(s, config, input.rules ?? LEGACY_RULES, unsettled);
 // Un fallo confirmado no es incierto, pero no concede un retry automático sin diagnóstico.
 const latest = s.operations.at(-1), rules = input.rules ?? LEGACY_RULES;
 if (latest?.status === "confirmed" && latest.receipt.outcome === "failed" && !(latest.kind === "review" && reviewSkipped(s))) return retryFailed(s, config, rules);
 if (s.segments.some(segment => segment.mode !== "closed")) return pause("activity-unsettled");
 // Sin presupuesto, Al rendirse decide; Land y Ship no gastan el tope (cerrar no es reintentar).
 const goOn = keepsGoing(rules, blockerLeft(s)), attemptsOut = s.budget.attemptsUsed >= config.budget.maxAttempts;
 const timeOut = s.budget.activeMilliseconds >= config.budget.activeSeconds * 1000, exhausted = timeOut || attemptsOut;
 if (timeOut && !goOn) return pause("budget-exhausted");
 const activeCorrection = correction(input, s, config);
 // Ceder al modelo termina el intento ya reservado; push sigue necesitando otra reserva.
 if (activeCorrection?.kind === "yield") return activeCorrection;
 if (attemptsOut && !goOn) return pause("budget-exhausted");
 // Una corrección en curso necesita su push, que sí gasta el tope: seguir no la puede terminar.
 if (activeCorrection) return exhausted ? pause("budget-exhausted") : activeCorrection;
 if (exhausted && s.stage === "review" && findingStatus(s) !== "clear") return giveUp(s, rules, "budget-exhausted");
 switch (s.stage) {
  case "review": return reviewOrFix(input, s, config);
  case "corrections": return pause("correction-facts-required");
  case "ready": case "land":
   if (!reviewSkipped(s) && !observedReview(s, input.reviewObserved)) return unobservedReview(s);
   if (findingStatus(s) !== "clear") return reviewOrFix(input, s, config);
   return offer(config, "land", "land");
  case "ship":
   if (config.ship.status === "unconfigured") return pause("ship-unconfigured");
   if (config.ship.status === "manual") return pause("ship-manual"); // La entrega la declara una persona.
   return offer(config, "ship", "ship");
 }
}
