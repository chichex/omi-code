// Listo para merge es un hecho durable, no un efecto ni permiso. CI/Review/Land/Ship siguen separados.
import { Value } from "typebox/value";
import { parseWorkflow, type WorkflowV2, MAX_HISTORY } from "./model.ts";
import { isApproved, recipeApprovalHash } from "./state.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
import { dataHash } from "./lifecycle-value.ts";
import { lifecycleFindingBlocks, bindLifecycleSubject, type EnabledLifecycle } from "./lifecycle-state.ts";
import { currentLifecyclePin } from "./lifecycle-budget.ts";
import { landLedgerHash } from "./land-invariants.ts";
import { LandFactsSchema, LandRiskSchema, type LandFacts, type LandRisk, type ReadyLand } from "./land-schema.ts";
import { PullSchema } from "./lifecycle-github-schema.ts";
import { githubReviewVerdict } from "./github-review-opinions.ts";
import { landSecurityHolds } from "./land-security.ts";
import { prBaseSha } from "./pr-base.ts";
export { landPullRequest } from "./land-operation.ts";
// attention: motivos por los que el merge pide el sí de la persona aunque Land diga auto; no lo bloquean.
// riskExceeded: lo único que faltó es que land.maxRisk acepte el riesgo de la receta (todo lo anterior se cumplió).
// Con maxRisk high-despite-warnings los avisos de seguridad siguen en attention, pero no sacan el merge automático.
export interface LandReadiness { ready: boolean; auto: boolean; riskExceeded: boolean; reasons: string[]; attention: string[]; summary: string; hash: string }
// Los comentarios sueltos no frenan Land; «Request changes» sí, de quien puede escribir en el repo, esté o no entre los
// revisores (#118). Vale su última opinión en cualquier commit: un push no la retira. Review usa el mismo criterio.
function assertGitHubReviews(f: LandFacts, configured: string[], required: number): void {
 const { valid, changesRequested, approvers } = githubReviewVerdict(f.reviews, f.reviewerPermissions, f.headSha);
 // El motivo dice de quién es y en qué commit: con uno viejo, la persona sabe qué descartar.
 if (valid && changesRequested.length) throw new Error(changesRequestedReason(changesRequested));
 const approved = approvers.filter(login => login !== f.pull.user.login.toLowerCase());
 lifecycleAssert(valid && approved.length >= required && configured.every(r => approved.includes(r.toLowerCase())), "reviews GitHub exigidas ausentes/dismissed o del autor");
}
/** Ej.: «Request changes de ada sobre abc1234: descartalo en GitHub o pedile que apruebe». */
function changesRequestedReason(reviews: LandFacts["reviews"]): string {
 const who = reviews.map(r => `${r.user?.login ?? "alguien"} sobre ${r.commit_id.slice(0, 7)}`).join(", de ");
 return `Request changes de ${who}: ${reviews.length > 1 ? "descartalos en GitHub o pediles que aprueben" : "descartalo en GitHub o pedile que apruebe"}`;
}
// Los motivos que ve la persona sobre el PR y sus checks van sin el prefijo «Lifecycle:»: dicen qué falta, no qué invariante cayó.
function landAssert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
type RequiredCheck = { context: string; appId: number | null };
type Check = LandFacts["checks"][number];
const matches = (check: Check, required: RequiredCheck) => check.context === required.context && (required.appId === null || check.appId === required.appId);
// Los nombres vienen de GitHub: sin backticks ni controles, para no romper el código del texto. Hasta 3, y «y N más».
const quote = (value: string) => `\`${value.replace(/[`\p{Cc}\p{Cf}]/gu, "").slice(0, 100)}\``;
function listed(values: string[]): string {
 const unique = [...new Set(values)], shown = unique.slice(0, 3).map(quote).join(", ");
 return unique.length > 3 ? `${shown} y ${unique.length - 3} más` : shown;
}
/** Requeridos = los de la protección de la rama + land.requiredChecks de la configuración aceptada. */
function checkStates(f: LandFacts, required: readonly RequiredCheck[]) {
 const by = (state: Check["state"]) => f.checks.filter(c => c.state === state).map(c => c.context);
 return { failed: by("failure"), unknown: by("unknown"), pending: by("pending"), missing: required.filter(r => !f.checks.some(c => matches(c, r))).map(r => r.context) };
}
const failedText = (names: string[]) => names.length > 1 ? `Fallaron los checks ${listed(names)}` : `Falló el check ${listed(names)}`;
const unknownText = (names: string[]) => names.length > 1 ? `Los checks ${listed(names)} terminaron sin resultado (skipped o neutral): Land exige que pasen` : `El check ${listed(names)} terminó sin resultado (skipped o neutral): Land exige que pase`;
const pendingText = (names: string[]) => `GitHub todavía no terminó ${listed(names)}`;
const missingText = (names: string[]) => names.length > 1 ? `GitHub todavía no empezó los checks requeridos ${listed(names)}` : `GitHub todavía no empezó el check requerido ${listed(names)}`;
const conflictsText = (base: string) => `El PR tiene conflictos con ${base}`;
const behindText = (base: string) => `El PR está atrás de ${base}: actualizá la rama con ${base}`;
const UNCOMPUTED = "GitHub todavía no calculó si se puede mergear";
const CHECKS_RUNNING = "GitHub todavía tiene checks en curso";
const UNKNOWN_CHECKS = "GitHub no informó el estado de los checks requeridos";
const NEW_FINDINGS = "Hay un comentario o hallazgo nuevo sin atender en el PR: corré /omi-work review";
/** blocked/unstable con todo en verde: la causa no está en los hechos que lee OMI (otra regla de la rama, por ejemplo). */
const stateText = (state: string, base: string) => ["blocked", "unstable"].includes(state)
 ? `GitHub bloquea el merge con todo en verde (estado ${quote(state)}): revisá las reglas de la rama ${base}` : `GitHub no deja mergear el PR (estado ${quote(state)})`;
/** Comentarios o hallazgos de GitHub de este HEAD que el ledger todavía no registró tal como están ahora. */
function newFindings(s: EnabledLifecycle, subjectId: string, f: LandFacts): LandFacts["findings"] {
 return f.findings.filter(x => x.body.trim()).filter(finding => !s.ledger.some(entry => {
  const o = entry.observations.at(-1); return o?.provider === "github" && o.externalId === finding.externalId && o.subjectId === subjectId && o.text === finding.body && o.resolved === (finding.resolved === true) && o.outdated === finding.outdated;
 }));
}
const strictBehind = (f: LandFacts) => f.protection.constraints.includes("strict_required_status_checks") && f.baseUpToDate !== true;
/** listo: nada que esperar de GitHub (landReadiness tiene la última palabra). pendiente: vale esperar y releer; `waiting`
 * es lo que se espera, para el avance. fallo: esperar no lo arregla. `grace`: pendiente sólo por el sondeo de gracia. */
export type LandWaitVerdict = { status: "listo" } | { status: "pendiente"; reason: string; waiting: string; grace?: true } | { status: "fallo"; reason: string };
/** Clasifica una lectura de Land sin efectos. Ej.: `cierre` en curso → pendiente; `cierre` en rojo, conflictos o el PR
 * en draft → fallo enseguida. blocked/unstable no dicen nada solos: con algo en curso es pendiente; con todo en verde,
 * un sondeo de gracia (`blockedGrace`) y después fallo. Lo que no es «listo» tampoco lo acepta landReadiness. */
export function landWaitVerdict(state: WorkflowV2, f: LandFacts, options: { blockedGrace: boolean }): LandWaitVerdict {
 const s = state.lifecycle, subject = s.status === "enabled" ? s.subjects.find(x => x.id === s.currentSubject) : undefined;
 if (s.status !== "enabled" || !subject) return { status: "fallo", reason: "Falta el PR adoptado vigente" };
 const p = f.pull, base = p.base.ref, required = [...(f.protection.requiredChecks ?? []), ...currentLifecyclePin(s).accepted.block.land.requiredChecks];
 const checks = checkStates(f, required);
 if (p.merged) return { status: "fallo", reason: "El PR ya se mergeó" };
 if (p.state !== "open") return { status: "fallo", reason: "El PR está cerrado" };
 if (p.draft) return { status: "fallo", reason: "El PR sigue en draft" };
 if (checks.failed.length) return { status: "fallo", reason: failedText(checks.failed) };
 if (p.mergeable === false || p.mergeable_state === "dirty") return { status: "fallo", reason: conflictsText(base) };
 if (p.mergeable_state === "behind") return { status: "fallo", reason: behindText(base) };
 // strict exige el PR al día con la punta de main. Si GitHub todavía no dice `behind`, lo dice la comparación con la punta.
 if (strictBehind(f)) return { status: "fallo", reason: behindText(base) };
 if (checks.unknown.length) return { status: "fallo", reason: unknownText(checks.unknown) };
 if (newFindings(s, subject.id, f).length) return { status: "fallo", reason: NEW_FINDINGS };
 if (checks.pending.length) return { status: "pendiente", reason: pendingText(checks.pending), waiting: `${listed(checks.pending)} en curso` };
 if (checks.missing.length) return { status: "pendiente", reason: missingText(checks.missing), waiting: `${listed(checks.missing)} sin empezar` };
 if (f.checkState === "pending") return { status: "pendiente", reason: CHECKS_RUNNING, waiting: "checks en curso" };
 // Recién sacado de draft, GitHub puede seguir informando el estado viejo hasta recalcularlo.
 if (p.mergeable === null || p.mergeable_state === "unknown" || p.mergeable_state === "draft") return { status: "pendiente", reason: UNCOMPUTED, waiting: "calcula si se puede mergear" };
 if (!["success", "not-required"].includes(f.checkState)) return { status: "fallo", reason: UNKNOWN_CHECKS };
 if (p.mergeable_state === "clean") return { status: "listo" };
 if (["blocked", "unstable"].includes(p.mergeable_state) && options.blockedGrace) return { status: "pendiente", reason: stateText(p.mergeable_state, base), waiting: `confirma el estado ${quote(p.mergeable_state)} del merge`, grace: true };
 return { status: "fallo", reason: stateText(p.mergeable_state, base) };
}
export function landReadiness(original: unknown, observed: unknown, witness: unknown): LandReadiness {
 const result: LandReadiness = { ready: false, auto: false, riskExceeded: false, reasons: [], attention: [], summary: "", hash: "" };
 try {
  const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled" && state.pullRequest?.ownership === "adopted" && state.status === "active" && isApproved(state), "falta trabajo/PR adoptado y receta vigente");
  const s = state.lifecycle, config = currentLifecyclePin(s).accepted.block, subject = s.subjects.find(x => x.id === s.currentSubject);
  lifecycleAssert(subject && !subject.mergedSha && ["review", "ready", "land"].includes(s.stage) && state.steps.every(step => step.status === "done"), "falta sujeto actual o hay correcciones pendientes");
  lifecycleAssert(Value.Check(LandFactsSchema, observed) && Value.Check(LandRiskSchema, witness), "hechos/riesgo Land incompletos"); const f = observed, risk = witness;
  lifecycleAssert(f.complete && f.localVerified && f.repo === s.root.repo && f.number === subject.number && f.headSha === subject.headSha && f.baseSha === prBaseSha(s, subject) && f.contentHash === subject.contentHash, "HEAD/base/contenido/facts incompletos u obsoletos");
  lifecycleAssert(subject.base === config.land.base && state.pullRequest.base === config.land.base, "base del PR no coincide con land.base aceptada");
  lifecycleAssert(state.pullRequest.head === f.headSha && f.pull.number === f.number && f.pull.head.sha === f.headSha && f.pull.base.sha === f.baseSha && f.pull.head.ref === subject.branch && f.pull.base.ref === subject.base && f.pull.base.repo.full_name.toLowerCase() === f.repo && f.pull.head.repo?.full_name.toLowerCase() === f.repo, "identidad PR/rama/base ajena");
  // Un motivo por condición (antes, uno solo: «PR draft/cerrado, mergeability desconocida o no limpio»). Lo exigido no
  // cambia: abierto, sin mergear, fuera de draft, mergeable === true y, más abajo, mergeable_state === "clean".
  landAssert(!f.pull.merged, "El PR ya se mergeó");
  landAssert(f.pull.state === "open", "El PR está cerrado");
  landAssert(!f.pull.draft, "El PR sigue en draft");
  landAssert(f.pull.mergeable !== false && f.pull.mergeable_state !== "dirty", conflictsText(subject.base));
  landAssert(f.pull.mergeable_state !== "behind", behindText(subject.base));
  landAssert(f.pull.mergeable === true && f.pull.mergeable_state !== "unknown", UNCOMPUTED);
  lifecycleAssert(f.protection.status === "known" && f.protection.requiredChecks !== null && f.protection.requiredReviewCount !== null && f.protection.allowedMethods?.includes(config.land.method) && f.protection.actorCanPush === true, "protecciones/método/permisos efectivos desconocidos o incompatibles");
  // strict: el HEAD tiene que incluir la punta actual de la base (lo mismo que exige antes, dicho para la persona).
  landAssert(!strictBehind(f), behindText(subject.base));
  lifecycleAssert(!(config.land.method === "merge" && f.protection.constraints.includes("required_linear_history")), "regla efectiva exige historia lineal");
  // Todo check en success y cada requerido presente (de su app, si la fija): lo mismo que antes, dicho por check.
  const checks = checkStates(f, [...f.protection.requiredChecks, ...config.land.requiredChecks]);
  landAssert(!checks.failed.length, failedText(checks.failed));
  landAssert(!checks.pending.length, pendingText(checks.pending));
  landAssert(!checks.missing.length, missingText(checks.missing));
  landAssert(!checks.unknown.length, unknownText(checks.unknown));
  landAssert(["success", "not-required"].includes(f.checkState) && f.checks.every(c => c.state === "success"), f.checkState === "pending" ? CHECKS_RUNNING : UNKNOWN_CHECKS);
  // Al rendirse = seguir (#115): una Review que no corrió queda saltada y anotada; Land sigue con sus otras comprobaciones.
  const provider = config.review.provider, skipped = !!s.reviewSkips?.some(k => k.subjectId === subject.id);
  assertGitHubReviews(f, provider.kind === "github" ? provider.reviewers : [], f.protection.requiredReviewCount);
  lifecycleAssert(skipped || s.operations.some(o => o.kind === "review" && o.status === "confirmed" && o.receipt.outcome === "succeeded" && (o.receipt.verifiedSubjectId ?? o.subjectId) === subject.id), "falta Review inicial confirmada del SHA actual");
  // Al rendirse = seguir (#115): con hallazgos diferidos y anotados, la Review que pidió cambios no frena Land. Sólo los
  // que esa Review observó en este HEAD: un diferido arrastrado de otro (#122) no dice nada de la Review actual.
  const deferred = s.ledger.some(f => f.dispositions.at(-1)?.status === "deferred" && f.dispositions.at(-1)?.subjectId === subject.id && f.observations.at(-1)?.subjectId === subject.id);
  if (provider.kind !== "github") lifecycleAssert(deferred || skipped || s.approvals.some(a => a.subjectId === subject.id && a.provider === provider.kind && a.state === "approved"), "review local/GHA actual no confirmada; no sustituye GitHub");
  lifecycleAssert(!lifecycleFindingBlocks(s).length, "hay hallazgos pendientes/humano/evidencia obsoleta");
  landAssert(!newFindings(s, subject.id, f).length, NEW_FINDINGS);
  // GitHub marca blocked/unstable mientras corre un check o falta una review exigida: esos motivos ya se dijeron arriba.
  // Lo que queda es otra regla de la rama, y va después para no tapar un motivo más preciso.
  landAssert(f.pull.mergeable_state === "clean", stateText(f.pull.mergeable_state, subject.base));
  lifecycleAssert(risk.scopeHash === recipeApprovalHash(state) && risk.risk !== "unknown", "riesgo/alcance desconocido");
  // Último assert: si falla, es lo único que falta. Los anteriores cortan antes y no lo marcan.
  result.riskExceeded = risk.risk === "high" && config.land.maxRisk === "low";
  lifecycleAssert(!result.riskExceeded, "la receta es de riesgo alto y Land acepta hasta riesgo bajo (land.maxRisk)");
  result.ready = true; const holds = landSecurityHolds(state, risk, subject.contentHash), hold = holds.join(". "); result.attention = holds;
  const held = !!hold && config.land.maxRisk !== "high-despite-warnings";
  result.auto = !held && config.land.mode === "auto" && config.ship.status !== "unconfigured" && risk.source !== "model" && risk.authorityHash === landAuthorityHash(state);
  result.hash = landSnapshotHash(state, f, risk);
  result.summary = JSON.stringify({ ...(hold ? { attention: hold } : {}), objective: state.recipe?.objective, scope: state.recipe?.scope, outOfScope: state.recipe?.outOfScope, repo: f.repo, pr: f.number, headSha: f.headSha, baseSha: f.baseSha, base: subject.base, method: config.land.method,
   checks: f.checks, reviews: f.reviews.map(({ id, user, state, commit_id }) => ({ id, reviewer: user?.login, state, headSha: commit_id })), findings: s.ledger, warnings: state.reviews.filter(r => r.verdict !== "pass"), risk,
   ship: config.ship, note: "Listo para merge no es permiso de merge ni entrega; se releen hechos/reglas antes del efecto" }, null, 2);
  lifecycleAssert(Buffer.byteLength(result.summary) <= 1000000, "resumen demasiado grande; no se recorta para aprobar");
 } catch (e) { result.ready = false; result.auto = false; result.attention = []; result.reasons.push(e instanceof Error ? e.message : "Land desconocido"); }
 return result;
}
/** La firma del testigo de riesgo para auto-Land, como Fix firma su push: la política vigente (el pin) y quién aprobó la
 * receta (una persona o Foundations). Otro pin u otra aprobación cambian la firma y el merge vuelve a pedir el sí. */
export function landAuthorityHash(state: WorkflowV2): string {
 lifecycleAssert(state.lifecycle.status === "enabled", "lifecycle deshabilitado");
 return dataHash({ authority: "land-policy-v1", repo: state.lifecycle.root.repo, configHash: state.lifecycle.pinHash, approval: state.approval });
}
export function landSnapshotHash(state: WorkflowV2, facts: LandFacts, risk: LandRisk): string {
 lifecycleAssert(state.lifecycle.status === "enabled", "lifecycle deshabilitado");
 return dataHash({ subjectId: state.lifecycle.currentSubject, configHash: state.lifecycle.pinHash, sourceHash: state.source.hash, recipeHash: recipeApprovalHash(state), ledgerHash: landLedgerHash(state.lifecycle), facts, risk });
}
export function prepareLand(original: unknown, observed: unknown, witness: unknown, at: string): WorkflowV2 {
 const state = parseWorkflow(JSON.stringify(original)), readiness = landReadiness(state, observed, witness);
 lifecycleAssert(readiness.ready && Value.Check(LandFactsSchema, observed) && Value.Check(LandRiskSchema, witness) && state.lifecycle.status === "enabled" && state.lifecycle.currentSubject, readiness.reasons.join("; ") || "Land no listo");
 const s = state.lifecycle, subjectId = s.currentSubject; lifecycleAssert(subjectId, "falta sujeto actual");
 const snapshot: ReadyLand = { subjectId, configHash: s.pinHash, sourceHash: state.source.hash, recipeHash: recipeApprovalHash(state), ledgerHash: landLedgerHash(s), hash: readiness.hash, facts: structuredClone(observed), risk: structuredClone(witness), summary: readiness.summary, at };
 if (s.ready?.hash !== snapshot.hash) { if (s.ready) s.readyHistory = [...(s.readyHistory ?? []), s.ready]; s.ready = snapshot; }
 s.stage = "ready"; state.phase = "land"; state.revision++; state.activity = "Listo para merge; esperando permiso específico del PR/SHA"; state.history = [...state.history, { at, phase: state.phase, activity: state.activity }].slice(-MAX_HISTORY);
 return parseWorkflow(JSON.stringify(state));
}
export function acceptObservedMerge(original: unknown, observed: unknown, provenance: { source: "external" | "operation"; operationId?: string; at: string }): WorkflowV2 {
 const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled" && state.pullRequest?.ownership === "adopted" && Value.Check(PullSchema, observed), "falta PR/merge observado válido");
 const s = state.lifecycle, subject = s.subjects.find(x => x.id === s.currentSubject);
 lifecycleAssert(subject && observed.merged && observed.state === "closed" && observed.merge_commit_sha && observed.number === state.pullRequest.number && observed.head.sha === state.pullRequest.head && observed.head.sha === subject.headSha && observed.head.ref === subject.branch && observed.base.ref === subject.base && observed.base.repo.full_name.toLowerCase() === s.root.repo && observed.head.repo?.full_name.toLowerCase() === s.root.repo, "merge externo ajeno/HEAD distinto o sin SHA integrado");
 const mergedSubjectId = `merged:${subject.number}:${observed.merge_commit_sha}`;
 state.lifecycle = bindLifecycleSubject(s, { id: mergedSubjectId, repo: subject.repo, number: subject.number, branch: subject.branch, base: subject.base, headSha: subject.headSha, baseSha: subject.baseSha, contentHash: subject.contentHash, mergedSha: observed.merge_commit_sha }, { id: `merge:${observed.merge_commit_sha}`, source: "merge", at: provenance.at });
 const fact = { subjectId: subject.id, mergedSubjectId, repo: s.root.repo, pr: subject.number, headSha: subject.headSha, mergeSha: observed.merge_commit_sha, base: subject.base, ...(observed.merged_at && Number.isFinite(Date.parse(observed.merged_at)) ? { mergedAt: observed.merged_at } : {}), ...provenance };
 if (!(state.lifecycle.merges ?? []).some(m => m.mergeSha === fact.mergeSha && m.pr === fact.pr)) state.lifecycle.merges = [...(state.lifecycle.merges ?? []), fact];
 state.lifecycle.stage = "ship"; state.phase = "ship"; state.revision++; state.activity = "Merge observado: Land hecho, entrega todavía no verificada";
 return parseWorkflow(JSON.stringify(state));
}
