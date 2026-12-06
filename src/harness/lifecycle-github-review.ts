// Review GitHub observada por el host. Checks, hallazgos y aprobación son hechos separados.
import { Type, type Static } from "typebox";
import { GitHubReadClient, GitHubReadError, GITHUB_LOGIN, MAX_GITHUB_READ_BYTES } from "./lifecycle-github-read.ts";
import { ExpectedReviewSchema, PullSchema, ReviewSchema, CommentSchema, InlineSchema, StatusSchema, CheckRunSchema, githubChecked, text } from "./lifecycle-github-schema.ts";
import { ReviewerPermissionSchema } from "./land-schema.ts";
import { readGitHubProtection, unknownProtection, type GitHubProtection, type RequiredGitHubCheck } from "./lifecycle-github-protection.ts";
import { lifecycleRef } from "./lifecycle-config.ts";
import { githubReviewVerdict } from "./github-review-opinions.ts";
import { findingText, reviewerFinding } from "./github-findings.ts";
import { pullChange } from "./pr-changed.ts";
export { GitHubReadClient, GitHubReadError, MAX_GITHUB_READ_BYTES };
export interface GitHubFindingObservation {
 externalId: string; source: "review" | "inline" | "comment"; reviewer: string | null; body: string;
 commitSha: string | null; binding: "head" | "outdated" | "unbound"; path: string | null; line: number | null;
 resolved: boolean | null; outdated: boolean;
}
type ReviewerPermission = Static<typeof ReviewerPermissionSchema>;
const Permission = Type.Object({ permission: ReviewerPermissionSchema.properties.permission, user: Type.Object({ login: text(100) }) });
export interface ObservedGitHubCheck { id: number; context: string; appId: number | null; source: "status" | "check-run"; state: "success" | "failure" | "pending" | "unknown" }
export interface GitHubReviewObservation {
 complete: boolean; repo: string; number: number; headSha: string; baseSha: string; contentHash: string;
 approval: "approved" | "changes-requested" | "unknown";
 checkState: "success" | "failure" | "pending" | "unknown" | "not-required";
 protection: GitHubProtection; reviews: Static<typeof ReviewSchema>[]; checks: ObservedGitHubCheck[];
 /** El permiso en el repo de cada persona que dejó una review: Review y Land sólo cuentan a quien puede escribir. */
 reviewerPermissions: ReviewerPermission[];
 inlineComments: GitHubFindingObservation[]; comments: GitHubFindingObservation[]; findings: GitHubFindingObservation[]; problems: string[];
 /** Qué cambió del PR fuera de OMI (pullChange), si la lectura no se completó por eso: esperar no lo arregla. */
 changed?: string;
}
/** El PR leído ya no es el esperado: `changed` dice qué. Sigue siendo una lectura incompleta, con su dato aparte. */
export class PullChangedError extends GitHubReadError {
 readonly changed: string;
 constructor(changed: string) { super("Cambió la identidad/HEAD/base del PR; evidencia obsoleta"); this.changed = changed; }
}
function pullIdentity(pull: Static<typeof PullSchema>, expected: Static<typeof ExpectedReviewSchema>): void {
 const changed = pullChange(pull, expected); if (changed) throw new PullChangedError(changed);
}
// El mismo criterio que Land (githubReviewVerdict): un «Request changes» que frena Land no deja a Review en approved.
function approvalState(reviews: Static<typeof ReviewSchema>[], permissions: ReviewerPermission[], reviewers: string[], head: string): GitHubReviewObservation["approval"] {
 const { valid, changesRequested, approvers } = githubReviewVerdict(reviews, permissions, head); if (!valid) return "unknown";
 if (changesRequested.length) return "changes-requested";
 return reviewers.length > 0 && reviewers.every(login => approvers.includes(login.toLowerCase())) ? "approved" : "unknown";
}
/** Un GET por persona que dejó una review. Ej.: ada → `collaborators/ada/permission` → write. */
async function readReviewerPermissions(client: GitHubReadClient, reviews: Static<typeof ReviewSchema>[], signal: AbortSignal): Promise<ReviewerPermission[]> {
 const permissions: ReviewerPermission[] = [];
 for (const login of new Set(reviews.flatMap(review => review.user ? [review.user.login] : []))) {
  if (!GITHUB_LOGIN.test(login)) throw new GitHubReadError("Reviewer inválido");
  const response = githubChecked(Permission, await client.json(`repos/${client.repo}/collaborators/${encodeURIComponent(login)}/permission`, signal));
  if (response.user.login.toLowerCase() !== login.toLowerCase()) throw new GitHubReadError("Permiso de otro reviewer");
  permissions.push({ login, permission: response.permission });
 }
 return permissions;
}
export function stateOfChecks(checks: ObservedGitHubCheck[], protection: GitHubProtection): GitHubReviewObservation["checkState"] {
 if (protection.requiredChecks === null) return "unknown";
 const required: RequiredGitHubCheck[] = protection.requiredChecks;
 const selected: (ObservedGitHubCheck | undefined)[] = [...checks, ...required.flatMap(required => {
  const matches = checks.filter(c => c.context === required.context && (required.appId === null || c.appId === required.appId));
  return matches.length ? matches : [undefined];
 })];
 if (selected.some(c => c?.state === "failure")) return "failure";
 if (selected.some(c => c?.state === "pending")) return "pending";
 if (selected.some(c => !c || c.state === "unknown")) return "unknown";
 return selected.length ? "success" : "not-required";
}
export function observedChecks(statuses: Static<typeof StatusSchema>[], runs: Static<typeof CheckRunSchema>[], head: string): ObservedGitHubCheck[] {
 const checks: ObservedGitHubCheck[] = statuses.map(status => ({ id: status.id, context: status.context, appId: null, source: "status", state: status.state === "success" ? "success" : ["failure", "error"].includes(status.state) ? "failure" : status.state === "pending" ? "pending" : "unknown" }));
 for (const run of runs) {
  if (run.head_sha !== head) throw new GitHubReadError("Check de otro SHA");
  const state = run.status !== "completed" ? ["queued", "in_progress", "requested", "waiting", "pending"].includes(run.status) ? "pending" : "unknown"
   : run.conclusion === "success" ? "success" : ["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(run.conclusion ?? "") ? "failure" : "unknown";
  checks.push({ id: run.id, context: run.name, appId: run.app?.id ?? null, source: "check-run", state });
 }
 // El historial de statuses no vuelve verde un contexto cuyo último resultado falló.
 return [...new Map(checks.sort((a, b) => a.id - b.id).map(check => [JSON.stringify([check.source, check.context, check.appId]), check])).values()];
}
function inlineObservation(comment: Static<typeof InlineSchema>, head: string): GitHubFindingObservation {
 return { externalId: String(comment.id), source: "inline", reviewer: comment.user?.login ?? null, body: findingText(comment.body), commitSha: comment.commit_id,
  binding: comment.commit_id === head ? "head" : "outdated", path: comment.path, line: comment.line, resolved: comment.resolved ?? null, outdated: comment.outdated === true || comment.commit_id !== head };
}
/** Lectura completa o unknown. Nunca solicita reviewers, hace push, mergea ni dispara workflows. */
async function collectGitHubReview(client: GitHubReadClient, input: unknown, configuredReviewers: unknown, extraChecks: unknown, signal: AbortSignal, minimumReviewers: number): Promise<GitHubReviewObservation> {
 const result: GitHubReviewObservation = { complete: false, repo: client.repo, number: 0, headSha: "", baseSha: "", contentHash: "", approval: "unknown", checkState: "unknown", protection: unknownProtection(), reviews: [], checks: [], reviewerPermissions: [], inlineComments: [], comments: [], findings: [], problems: [] };
 try {
  const expected = githubChecked(ExpectedReviewSchema, input);
  const reviewers = githubChecked(Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { minItems: minimumReviewers, maxItems: 1000 }), configuredReviewers);
  if (expected.repo !== client.repo || !lifecycleRef(expected.base) || !lifecycleRef(expected.branch) || new Set(reviewers.map(login => login.toLowerCase())).size !== reviewers.length) throw new GitHubReadError("Identidad/reviewers no válidos");
  Object.assign(result, { number: expected.number, headSha: expected.headSha, baseSha: expected.baseSha, contentHash: expected.contentHash });
  const prefix = `repos/${client.repo}`; const pr = `${prefix}/pulls/${expected.number}`;
  const before = githubChecked(PullSchema, await client.json(pr, signal)); pullIdentity(before, expected);
  if (before.state !== "open" || before.merged) throw new GitHubReadError("Review requiere PR abierto");
  // Cada cuerpo queda acotado como el texto de un hallazgo: un comentario largo no rompe el ledger ni engorda los hechos Land.
  result.reviews = (await client.collection(`${pr}/reviews`, ReviewSchema, signal)).map(review => ({ ...review, body: findingText(review.body) }));
  const inline = await client.collection(`${pr}/comments`, InlineSchema, signal);
  const comments = await client.collection(`${prefix}/issues/${expected.number}/comments`, CommentSchema, signal);
  const statuses = await client.collection(`${prefix}/commits/${expected.headSha}/statuses`, StatusSchema, signal);
  const runs = await client.collection(`${prefix}/commits/${expected.headSha}/check-runs`, CheckRunSchema, signal, "check_runs");
  result.protection = await readGitHubProtection(client, expected.base, extraChecks, signal);
  result.reviewerPermissions = await readReviewerPermissions(client, result.reviews, signal);
  result.inlineComments = inline.map(comment => inlineObservation(comment, expected.headSha));
  result.comments = comments.map(comment => ({ externalId: String(comment.id), source: "comment", reviewer: comment.user?.login ?? null, body: findingText(comment.body), commitSha: null, binding: "unbound", path: null, line: null, resolved: null, outdated: false }));
  const reviewBodies = result.reviews.filter(review => review.body.trim()).map(review => ({ externalId: String(review.id), source: "review" as const, reviewer: review.user?.login ?? null, body: review.body, commitSha: review.commit_id, binding: review.commit_id === expected.headSha ? "head" as const : "outdated" as const, path: null, line: null, resolved: null, outdated: review.commit_id !== expected.headSha }));
  // Hallazgo = lo escribió un revisor configurado y no es una nota de OMI (#115). Land relee con este mismo filtro.
  result.findings = [...result.inlineComments, ...result.comments, ...reviewBodies].filter(finding => reviewerFinding(reviewers, finding.reviewer, finding.body));
  result.checks = observedChecks(statuses, runs, expected.headSha);
  const after = githubChecked(PullSchema, await client.json(pr, signal)); pullIdentity(after, expected);
  if (after.state !== before.state || after.merged !== before.merged || after.draft !== before.draft) throw new GitHubReadError("Cambió el PR durante la lectura");
  if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024 - 65536) throw new GitHubReadError("Snapshot demasiado grande; no se omiten hallazgos para aprobar");
  signal.throwIfAborted(); result.complete = true;
  result.approval = approvalState(result.reviews, result.reviewerPermissions, reviewers, expected.headSha); result.checkState = stateOfChecks(result.checks, result.protection);
  if (result.protection.status === "unknown") result.problems.push("Protecciones efectivas desconocidas: no habilita Land automático");
  return result;
 } catch (error) {
  result.complete = false; result.approval = "unknown"; result.checkState = "unknown";
  if (error instanceof PullChangedError) result.changed = error.changed;
  // El código HTTP dice la causa sin el cuerpo remoto. Ej.: «… (HTTP 403)» es un límite de la API o un token sin permiso.
  result.problems.push(error instanceof GitHubReadError ? `${error.message}${error.status !== null ? ` (HTTP ${error.status})` : ""}` : "No se completó la lectura GitHub; no acredita avance"); return result;
 }
}
export function readGitHubReview(client: GitHubReadClient, input: unknown, configuredReviewers: unknown, extraChecks: unknown, signal: AbortSignal): Promise<GitHubReviewObservation> {
 return collectGitHubReview(client, input, configuredReviewers, extraChecks, signal, 1);
}
/** Land observa también protecciones/reviews cuando el provider de Review es local/GHA. Vacío NO aprueba GitHub. */
export function readGitHubMergeReview(client: GitHubReadClient, input: unknown, configuredReviewers: unknown, extraChecks: unknown, signal: AbortSignal): Promise<GitHubReviewObservation> {
 return collectGitHubReview(client, input, configuredReviewers, extraChecks, signal, 0);
}
