// Hechos de una Review ya confirmada: hallazgos al ledger, checks y opinión separados. Nunca permiso de Land.
import { validateLifecycleState, lifecycleAssert, sourceKey } from "./lifecycle-invariants.ts";
import { disposeLifecycleFindings, ingestLifecycleFinding } from "./lifecycle-state.ts";
import type { EnabledLifecycle } from "./lifecycle-state-schema.ts";
import { findingText } from "./github-findings.ts";
import { DEFERRED_SEVERITIES, DEFERRED_SEVERITY_REASON, type ReviewSeverity } from "./review-severity.ts";

export interface ReviewFinding { externalId: string; text: string; severity: ReviewSeverity; resolved: boolean; outdated: boolean }
export interface ReviewCheck { context: string; appId: number | null; state: "success" | "failure" | "pending" | "unknown"; externalId: string }
export interface ReviewFacts {
 operationId: string; provider: "github" | "gha" | "local"; at: string;
 findings: ReviewFinding[]; checks: ReviewCheck[];
 /** null: el proveedor no opina (por ejemplo, GitHub sin reviewers que hayan respondido). */
 approval: { reviewer: string; state: "approved" | "changes-requested" | "unknown"; externalId: string } | null;
}
const bounded = (value: string, max = 256) => value.slice(0, max);
/** Un low recién observado queda diferido en el HEAD de la Review: no abre ronda y Land lo acepta como anotado. Sólo si su
 * última observación todavía no tiene una disposición de ese HEAD: lo ya decidido (aceptado para una ronda, corregido,
 * arrastrado) no se pisa. Ej.: Review con L1 low y M1 medium → L1 deferred, M1 sin disposición (abre ronda). */
function lowDeferral(s: EnabledLifecycle, key: string, subjectId: string, at: string) {
 const f = s.ledger.find(x => x.key === key), o = f?.observations.at(-1), d = f?.dispositions.at(-1);
 if (!f || !o || !DEFERRED_SEVERITIES.includes(o.severity)) return [];
 if (d && d.subjectId === subjectId && d.observationHash === o.hash && d.observationSequence === f.observations.length) return [];
 return [{ findingId: f.id, subjectId, observationHash: o.hash, status: "deferred", evidenceIds: [], reason: DEFERRED_SEVERITY_REASON, at }];
}
/** Sólo para una operación review confirmada del sujeto actual; un hecho repetido no se duplica. */
export function recordLifecycleReview(original: unknown, facts: ReviewFacts): EnabledLifecycle {
 const initial = validateLifecycleState(original); lifecycleAssert(initial.status === "enabled", "lifecycle deshabilitado");
 const op = initial.operations.find(o => o.id === facts.operationId);
 lifecycleAssert(op?.kind === "review" && op.status === "confirmed" && op.receipt.outcome === "succeeded" && op.subjectId === initial.currentSubject, "Review sin recibo confirmado del sujeto actual");
 let s = structuredClone(initial);
 const subject = s.subjects.find(x => x.id === op.subjectId); lifecycleAssert(subject, "sujeto de la Review inexistente");
 const keys = new Set<string>();
 for (const finding of facts.findings) {
  if (!finding.text.trim()) continue;
  const externalId = bounded(finding.externalId);
  s = ingestLifecycleFinding(s, { id: bounded(`${facts.operationId}:${finding.externalId}`), provider: facts.provider, externalId, operationId: op.id, subjectId: op.subjectId,
   text: findingText(finding.text), severity: finding.severity, resolved: finding.resolved, outdated: finding.outdated, at: facts.at });
  // Por su clave y no por id: con GitHub, el mismo comentario releído en otra Review conserva el id de la primera.
  keys.add(sourceKey(facts.provider, externalId, op.id, subject));
 }
 // En lote, después de ingerir: una disposición por hallazgo revalidaba el estado entero cada vez (300 low tardaban ~3,7× 300 high).
 const deferrals = [...keys].flatMap(key => lowDeferral(s, key, op.subjectId, facts.at));
 if (deferrals.length) s = disposeLifecycleFindings(s, deferrals);
 for (const check of facts.checks) {
  // Un status sin app no identifica al emisor: queda en la lectura, no como check acreditado.
  if (check.appId === null) continue;
  // Un cambio de estado (pending → success) es otro hecho, append-only; la proyección usa el último por check.
  const externalId = bounded(check.externalId), previous = s.checks.filter(c => c.subjectId === op.subjectId && c.externalId === externalId);
  if (previous.at(-1)?.state === check.state) continue;
  s.checks.push({ id: bounded(`${op.id}:check:${externalId}:${previous.length + 1}`), subjectId: op.subjectId, context: bounded(check.context, 1000), appId: check.appId, state: check.state, externalId, at: facts.at });
 }
 if (facts.approval) {
  const previous = s.approvals.filter(a => a.subjectId === op.subjectId && a.provider === facts.provider);
  if (previous.at(-1)?.state !== facts.approval.state) s.approvals.push({ id: bounded(`${op.id}:approval:${previous.length + 1}`), subjectId: op.subjectId, provider: facts.provider, reviewer: bounded(facts.approval.reviewer), state: facts.approval.state, externalId: bounded(facts.approval.externalId), at: facts.at });
 }
 const checked = validateLifecycleState(s); lifecycleAssert(checked.status === "enabled", "lifecycle inválido después de la Review"); return checked;
}
