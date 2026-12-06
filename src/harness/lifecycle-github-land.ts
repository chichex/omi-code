// Hechos Land nuevos, no una aprobación derivada de provider local/GHA ni del listado informativo de runs.
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { Runner } from "../core/exec.ts";
import { parseWorkflow } from "./model.ts";
import { inspectCheckout, type CheckoutSnapshot } from "./git.ts";
import { currentLifecyclePin } from "./lifecycle-budget.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
import { GitHubReadClient, GitHubReadError, boundedGitHubRunner } from "./lifecycle-github-read.ts";
import { observedChecks, PullChangedError, readGitHubMergeReview, stateOfChecks } from "./lifecycle-github-review.ts";
import { baseRewritten, pullChange } from "./pr-changed.ts";
import type { LandRead } from "./land-wait.ts";
import { LandFactsSchema, LandPullSchema, type LandFacts } from "./land-schema.ts";
import { sha, text, githubChecked, StatusSchema, CheckRunSchema } from "./lifecycle-github-schema.ts";
import { prBaseSha } from "./pr-base.ts";
import { shorten } from "./words.ts";
const Branch = Type.Object({ name: text(128), commit: Type.Object({ sha }) });
const Compare = Type.Object({ status: Type.Enum(["ahead", "behind", "diverged", "identical"]), ahead_by: Type.Integer({ minimum: 0 }), behind_by: Type.Integer({ minimum: 0 }) });
type LandPull = LandFacts["pull"];
/** Del PR, los hechos guardan sólo lo que mira landReadiness. El crudo traía `updated_at`, `comments`, `body`...: un
 * comentario de OMI entre preparar Land y mergear cambiaba el hash y dejaba el merge incierto (#119, #122).
 * `merge_commit_sha` va en null: en un PR abierto es el commit de prueba que GitHub recalcula solo, y no decide nada. */
function landPull(pull: LandPull): LandPull {
 return { number: pull.number, state: pull.state, draft: pull.draft, merged: pull.merged, merge_commit_sha: null, mergeable: pull.mergeable, mergeable_state: pull.mergeable_state, user: { login: pull.user.login },
  head: { sha: pull.head.sha, ref: pull.head.ref, repo: pull.head.repo ? { full_name: pull.head.repo.full_name } : null }, base: { sha: pull.base.sha, ref: pull.base.ref, repo: { full_name: pull.base.repo.full_name } } };
}
/** Sondeo liviano mientras Land espera: PR, statuses y check-runs del HEAD sobre los últimos hechos completos. No
 * decide nada: si deja de estar pendiente, se relee todo con readGitHubLand. undefined ante cualquier error o si el PR
 * ya no es el mismo HEAD/base. */
export async function readGitHubLandProgress(client: GitHubReadClient, previous: LandFacts, signal: AbortSignal): Promise<LandFacts | undefined> {
 try {
  const prefix = `repos/${client.repo}`;
  const pull = landPull(githubChecked(LandPullSchema, await client.json(`${prefix}/pulls/${previous.number}`, signal)));
  if (pull.number !== previous.number || pull.head.sha !== previous.headSha || pull.base.sha !== previous.baseSha) return undefined;
  const statuses = await client.collection(`${prefix}/commits/${previous.headSha}/statuses`, StatusSchema, signal);
  const runs = await client.collection(`${prefix}/commits/${previous.headSha}/check-runs`, CheckRunSchema, signal, "check_runs");
  const checks = observedChecks(statuses, runs, previous.headSha); signal.throwIfAborted();
  return { ...previous, pull, checks, checkState: stateOfChecks(checks, previous.protection) };
 } catch { return undefined; }
}
/** Por qué no se pudo leer, para la persona: corto, en una línea, sin rutas absolutas, tokens ni controles. Los errores de
 * `gh` y de Git pueden traer rutas o credenciales; acá sólo llegan textos propios, pero se sanea igual. Ej.: «GitHub
 * respondió HTTP 403», «el checkout tiene cambios sin commitear». Una credencial sale entera, con `-` y `_`:
 * «GITHUB_TOKEN=abc» → «GITHUB_TOKEN=<token>», «Bearer x-y» → «Bearer <token>». Un SHA sin `token` delante queda. */
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|[^\s"',;)]+)`;
const CREDENTIALS: [RegExp, string][] = [
 [new RegExp(String.raw`\bAuthorization\s*:\s*(?:(?:Bearer|Basic|token)\s+)?${VALUE}`, "gi"), "Authorization: <token>"],
 [new RegExp(String.raw`\b(\w*(?:token|secret|key|password|passwd)\w*)\s*[=:]\s*${VALUE}`, "gi"), "$1=<token>"],
 [new RegExp(String.raw`\b(Bearer)\s+${VALUE}`, "gi"), "$1 <token>"],
 [/\b(Basic)\s+[A-Za-z0-9+/]{8,}=*/g, "$1 <token>"],
 [/\b(token)\s+[\w-]{20,}/gi, "$1 <token>"],
 [/(?:gh[opsur]_|github_pat_)[\w-]+/g, "<token>"],
];
function readCause(error: unknown): string {
 const raw = error instanceof GitHubReadError && error.status !== null ? `GitHub respondió HTTP ${error.status}` : error instanceof Error ? error.message : "";
 const unsafe = raw.replace(/^Lifecycle: /, "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
 const clean = CREDENTIALS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), unsafe).replace(/(^|[\s"'(=:])(?:[A-Za-z]:\\|\/)[^\s"')]*/g, "$1<ruta>");
 return shorten(clean, 200) || "error desconocido";
}
/** La punta real de la rama base. Ej.: `branches/main` → el SHA del último merge en main. */
export async function readBaseTip(client: GitHubReadClient, base: string, signal: AbortSignal): Promise<string> {
 const branch = githubChecked(Branch, await client.json(`repos/${client.repo}/branches/${encodeURIComponent(base)}`, signal));
 lifecycleAssert(branch.name === base, "la rama base cambió durante la lectura"); return branch.commit.sha;
}
const kept = (compared: Static<typeof Compare>) => compared.behind_by === 0 && ["ahead", "identical"].includes(compared.status);
/** `changed`: el PR cambió fuera de OMI (pullChange o main reescrito). Sin él, la lectura falló y releer puede arreglarla. */
export async function readGitHubLand(client: GitHubReadClient, original: unknown, options: { signal: AbortSignal; runner?: Runner; snapshot?: () => Promise<CheckoutSnapshot> }): Promise<LandRead> {
 try {
  const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled", "lifecycle no habilitado");
  const s = state.lifecycle, sub = s.subjects.find(x => x.id === s.currentSubject), config = currentLifecyclePin(s).accepted.block;
  lifecycleAssert(sub && !sub.mergedSha && sub.repo === client.repo, "falta sujeto/repo actual");
  const inspect = options.snapshot ?? (() => inspectCheckout(state.checkout, options.runner ?? boundedGitHubRunner, options.signal));
  const local = await inspect(); lifecycleAssert(local.clean, "el checkout tiene cambios sin commitear");
  lifecycleAssert(local.head === sub.headSha && local.fingerprint === sub.contentHash && local.branch === sub.branch, "el checkout no está en el HEAD adoptado del PR");
  // La base del PR (`pull.base.sha`) sigue atada al sujeto: si cambia sin un push de OMI, la lectura falla.
  const provider = config.review.provider, prBase = prBaseSha(s, sub);
  const expected = { repo: sub.repo, number: sub.number, headSha: sub.headSha, baseSha: prBase, branch: sub.branch, base: sub.base };
  const review = await readGitHubMergeReview(client, { ...expected, contentHash: sub.contentHash }, provider.kind === "github" ? provider.reviewers : [], config.land.requiredChecks, options.signal);
  if (review.changed) throw new PullChangedError(review.changed);
  lifecycleAssert(review.complete && review.protection.status === "known", review.problems.join("; ") || "reviews/checks/reglas incompletos");
  // La punta de main avanza con cada merge ajeno y GitHub no mueve por eso la base del PR. Sólo dice si el PR está atrás
  // (strict lo exige al día): se compara con la punta real. Ej.: base del PR X, main en A → behind_by > 0.
  const tip = await readBaseTip(client, sub.base, options.signal);
  // La punta tiene que contener la base del PR: si main se reescribió (force-push), un merge metería cambios que la
  // Review no vio. Ej.: base X, main en B sin X → behind_by > 0.
  if (tip !== prBase && !kept(githubChecked(Compare, await client.json(`repos/${client.repo}/compare/${prBase}...${tip}`, options.signal)))) throw new PullChangedError(baseRewritten(prBase, sub.base, tip));
  const compared = githubChecked(Compare, await client.json(`repos/${client.repo}/compare/${tip}...${sub.headSha}`, options.signal));
  const pull = landPull(githubChecked(LandPullSchema, await client.json(`repos/${client.repo}/pulls/${sub.number}`, options.signal)));
  const changed = pullChange(pull, expected); if (changed) throw new PullChangedError(changed);
  const after = await inspect(); lifecycleAssert(after.clean && after.head === local.head && after.fingerprint === local.fingerprint && after.branch === local.branch, "checkout cambió durante lectura Land");
  const facts: LandFacts = { complete: true, localVerified: true, baseUpToDate: kept(compared), reviewerPermissions: review.reviewerPermissions,
   repo: review.repo, number: review.number, headSha: review.headSha, baseSha: review.baseSha, contentHash: local.fingerprint, pull, protection: review.protection, checkState: review.checkState, checks: review.checks, reviews: review.reviews, findings: review.findings, problems: review.problems };
  lifecycleAssert(Value.Check(LandFactsSchema, facts), "facts Land no verificables"); options.signal.throwIfAborted(); return { status: "observed", facts };
 } catch (error) {
  const reason = `Lectura Land incompleta: ${readCause(error)}; no se suponen permisos, aprobaciones ni protecciones que no se leyeron`;
  return { status: "unknown", reason, ...(error instanceof PullChangedError ? { changed: error.changed } : {}) };
 }
}
