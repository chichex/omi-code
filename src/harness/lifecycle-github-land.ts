// Hechos Land nuevos, no una aprobación derivada de provider local/GHA ni del listado informativo de runs.
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Runner } from "../core/exec.ts";
import { parseWorkflow } from "./model.ts";
import { inspectCheckout, type CheckoutSnapshot } from "./git.ts";
import { currentLifecyclePin } from "./lifecycle-budget.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
import { GitHubReadClient, boundedGitHubRunner } from "./lifecycle-github-read.ts";
import { observedChecks, readGitHubMergeReview, stateOfChecks } from "./lifecycle-github-review.ts";
import { LandFactsSchema, LandPullSchema, type LandFacts } from "./land-schema.ts";
import { sha, text, githubChecked, StatusSchema, CheckRunSchema } from "./lifecycle-github-schema.ts";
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
export async function readGitHubLand(client: GitHubReadClient, original: unknown, options: { signal: AbortSignal; runner?: Runner; snapshot?: () => Promise<CheckoutSnapshot> }): Promise<{ status: "observed"; facts: LandFacts } | { status: "unknown"; reason: string }> {
 try {
  const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled", "lifecycle no habilitado");
  const s = state.lifecycle, sub = s.subjects.find(x => x.id === s.currentSubject), config = currentLifecyclePin(s).accepted.block;
  lifecycleAssert(sub && !sub.mergedSha && sub.repo === client.repo, "falta sujeto/repo actual");
  const inspect = options.snapshot ?? (() => inspectCheckout(state.checkout, options.runner ?? boundedGitHubRunner, options.signal));
  const local = await inspect(); lifecycleAssert(local.clean && local.head === sub.headSha && local.fingerprint === sub.contentHash && local.branch === sub.branch, "checkout no coincide con contenido adoptado");
  const provider = config.review.provider;
  const review = await readGitHubMergeReview(client, { repo: sub.repo, number: sub.number, headSha: sub.headSha, baseSha: sub.baseSha, branch: sub.branch, base: sub.base, contentHash: sub.contentHash }, provider.kind === "github" ? provider.reviewers : [], config.land.requiredChecks, options.signal);
  lifecycleAssert(review.complete && review.protection.status === "known", "reviews/checks/reglas incompletos");
  const branch = githubChecked(Branch, await client.json(`repos/${client.repo}/branches/${encodeURIComponent(sub.base)}`, options.signal));
  lifecycleAssert(branch.name === sub.base && branch.commit.sha === sub.baseSha, "base cambió durante la lectura");
  const compared = githubChecked(Compare, await client.json(`repos/${client.repo}/compare/${sub.baseSha}...${sub.headSha}`, options.signal));
  const pull = landPull(githubChecked(LandPullSchema, await client.json(`repos/${client.repo}/pulls/${sub.number}`, options.signal)));
  lifecycleAssert(pull.head.sha === sub.headSha && pull.base.sha === sub.baseSha && pull.head.ref === sub.branch && pull.base.ref === sub.base && pull.base.repo.full_name.toLowerCase() === client.repo, "HEAD/base cambiaron al finalizar");
  const after = await inspect(); lifecycleAssert(after.clean && after.head === local.head && after.fingerprint === local.fingerprint && after.branch === local.branch, "checkout cambió durante lectura Land");
  const facts: LandFacts = { complete: true, localVerified: true, baseUpToDate: compared.behind_by === 0 && ["ahead", "identical"].includes(compared.status), reviewerPermissions: review.reviewerPermissions,
   repo: review.repo, number: review.number, headSha: review.headSha, baseSha: review.baseSha, contentHash: local.fingerprint, pull, protection: review.protection, checkState: review.checkState, checks: review.checks, reviews: review.reviews, findings: review.findings, problems: review.problems };
  lifecycleAssert(Value.Check(LandFactsSchema, facts), "facts Land no verificables"); options.signal.throwIfAborted(); return { status: "observed", facts };
 } catch { return { status: "unknown", reason: "Lectura Land incompleta: no inventar permisos, aprobaciones ni protecciones vacías" }; }
}
