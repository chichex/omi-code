// #115: con Review por personas en GitHub, sólo son hallazgos los comentarios de los revisores configurados.
// Las notas que OMI deja en el PR (lo que decidió sola) y los comentarios de otros no traban la cadena hasta Land.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workflow, WorkflowV2 } from "../src/harness/model.ts";
import type { LifecycleConfig } from "../src/harness/lifecycle-config.ts";
import { omiAuthored } from "../src/harness/github-findings.ts";
import { persistGhaReviewRequest } from "../src/harness/gha-review-io.ts";
import { autonomyComment } from "../src/tui/development-autonomy.ts";
import { autonomyEntry } from "./helpers/autonomy.ts";
import type { LifecyclePorts } from "../src/tui/development-lifecycle.ts";
import { autoContinuity, continuityFixture } from "./helpers/lifecycle-continuity.ts";
import { fakeRunner } from "./helpers/runner.ts";

// Todo automático: continuidad y modos en auto, y las tres reglas de #115 sin frenar.
const rules = { dudas: "decidir", rendirse: "seguir", incierta: "repetir" } as const;
const allAuto = (block: LifecycleConfig) => { block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.land.mode = "auto"; };
function enabled(state: Workflow) {
 assert.ok(state.version === 2 && state.lifecycle.status === "enabled", "el host adoptó el PR recién publicado");
 return state.lifecycle;
}

test("Todo automático: la nota de OMI en el PR y el comentario de quien no revisa no traban la cadena; llega a Land y mergea", async t => {
 const { f, gh, head } = await continuityFixture(t, { rules, change: allAuto });
 gh.comments.push({ id: 701, login: "author", body: autonomyComment(autonomyEntry("autonomy:7", "Siguió sin preguntar")) });
 gh.comments.push({ id: 702, login: "mallory", body: "Yo no mergearía esto todavía" });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("pr");
 const state = await f.state(), s = enabled(state);
 assert.deepEqual(s.ledger, [], "ni la nota de OMI ni el comentario de mallory son hallazgos");
 assert.equal(gh.pull.merged, true, "llega a Land y mergea");
});

test("un comentario de 10000 caracteres de un revisor no rompe Review ni Land: queda recortado en el ledger, diferido, y mergea", async t => {
 const { f, gh, head } = await continuityFixture(t, { rules, change: block => { allAuto(block); block.corrections.maxRounds = 0; } });
 const long = "Falta cubrir el valor 3. ".repeat(400);
 assert.equal(long.length, 10000);
 // «Ada» con mayúscula: el login se compara sin distinguir mayúsculas contra el revisor configurado (ada).
 gh.comments.push({ id: 703, login: "Ada", body: long });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("pr");
 const state = await f.state(), s = enabled(state);
 assert.equal(s.ledger.length, 1, "un solo hallazgo: el del revisor; la nota que OMI publicó al seguir no lo es");
 const observed = s.ledger[0]!.observations.at(-1)!;
 assert.equal(observed.externalId, "703");
 assert.ok(observed.text.length <= 4000, `texto acotado: ${observed.text.length}`);
 assert.ok(observed.text.startsWith("Falta cubrir el valor 3."));
 assert.match(observed.text, /… \(recortado: 10000 caracteres/, "el hallazgo dice que se recortó");
 assert.equal(s.ledger[0]!.dispositions.at(-1)?.status, "deferred", "Al rendirse = seguir lo deja para después");
 assert.ok(gh.notes.some(omiAuthored), "OMI anotó en el PR que siguió, y Land releyó esa nota");
 assert.equal(gh.pull.merged, true, "Land relee el mismo hallazgo recortado y mergea");
});

// Review GHA que pasa sin hallazgos: un run del workflow configurado y su recibo omi-review-v1, sin red.
function passingGhaReview(checkout: Parameters<typeof persistGhaReviewRequest>[0]): NonNullable<LifecyclePorts["ghaReview"]> {
 return (state: WorkflowV2, id: string) => {
  const s = enabled(state), op = s.operations.find(o => o.id === id)!, subject = s.subjects.find(x => x.id === op.subjectId)!, workflowSha = "e".repeat(40);
  const request = { repo: s.root.repo, pr: subject.number, headSha: subject.headSha, baseSha: subject.baseSha, correlationId: op.correlationId, createdAfter: new Date(Date.parse(op.history[0]!.at) - 300000).toISOString(), workflow: { id: 7, path: ".github/workflows/claude-review.yml", ref: "main", sha: workflowSha } };
  const run = { id: 1001, workflow_id: 7, path: request.workflow.path, head_sha: workflowSha, head_branch: "main", event: "workflow_dispatch", display_title: `omi-review-v1 PR #${subject.number} ${op.correlationId}`, run_attempt: 1, status: "completed", conclusion: "success", created_at: new Date().toISOString(), repository: { full_name: s.root.repo } };
  let clock = 0;
  return { request, ports: { runner: fakeRunner(), timeoutSeconds: 60, now: () => clock, wait: async () => { clock += 10000; }, signal: AbortSignal.timeout(10000), beforeDispatch: async () => {},
   recordRequest: input => persistGhaReviewRequest(checkout, 42, id, input), listRuns: async () => [run],
   loadArtifact: async () => JSON.stringify({ version: 1, contract: "omi-review-v1", repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: request.baseSha, diffBaseSha: request.baseSha, workflowSha, materialHash: "f".repeat(64), correlationId: request.correlationId, runId: 1001, runAttempt: 1, fileCount: 1, materialComplete: true, state: "complete", verdict: "pass", findings: [] }),
   currentSubject: async () => ({ repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: request.baseSha }) } };
 };
}
/** Todo automático con Review por GHA: ningún comentario de GitHub es hallazgo. ada aprueba el HEAD, como pide la rama. */
async function allAutoWithGha(t: Parameters<typeof continuityFixture>[0]) {
 let ports: LifecyclePorts["ghaReview"];
 const fixture = await continuityFixture(t, { historical: true, rules, lifecycle: { ghaReview: (state, id) => ports?.(state, id) }, change: block => {
  allAuto(block); block.review.provider = { kind: "gha", workflow: "claude-review.yml", ref: "main", contract: "omi-review-v1" };
 } });
 ports = passingGhaReview(fixture.f.checkout);
 fixture.gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: fixture.head, body: "" });
 fixture.gh.comments.push({ id: 702, login: "mallory", body: "No mergear: rompe X" });
 return fixture;
}

// Review #118: los comentarios sueltos no frenan Land; para frenar se usa «Request changes», de quien puede escribir.
test("Todo automático con Review GHA: el comentario suelto de quien no revisa no frena; Land mergea", async t => {
 const { f, gh } = await allAutoWithGha(t);
 await f.command("adopt");
 const s = enabled(await f.state());
 assert.ok(s.operations.some(o => o.kind === "review" && o.status === "confirmed" && o.receipt.outcome === "succeeded"), "la Review GHA pasó");
 assert.deepEqual(s.ledger, [], "con GHA ningún comentario de GitHub es hallazgo");
 assert.equal(gh.pull.merged, true, "el comentario de mallory no frena el merge");
});
for (const [where, commit] of [["sobre el HEAD", "head"], ["sobre un commit anterior (un push no lo retira)", "old"]] as const) {
 test(`Todo automático con Review GHA: un Request changes de quien escribe y no está configurado, ${where}, frena Land`, async t => {
  const { f, gh, head } = await allAutoWithGha(t), sha = commit === "head" ? head : gh.pull.base;
  gh.reviews.push({ id: 602, login: "mallory", state: "CHANGES_REQUESTED", commit_id: sha, body: "No mergear: rompe X" });
  await f.command("adopt");
  const state = await f.state(), pause = state.version === 2 ? state.continuityPause : undefined;
  assert.equal(gh.pull.merged, false, "no mergea"); assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 0);
  assert.deepEqual(pause && { reason: pause.reason, stage: pause.stage }, { reason: "land-not-ready", stage: "land" });
  assert.match(pause?.detail ?? "", new RegExp(`Request changes de mallory sobre ${sha.slice(0, 7)}: descartalo en GitHub o pedile que apruebe`), "dice de quién es y en qué commit");
 });
}
test("Todo automático con Review GHA: el Request changes de quien no escribe en el repo no frena; Land mergea", async t => {
 const { f, gh, head } = await allAutoWithGha(t);
 gh.permissions.mallory = "read";
 gh.reviews.push({ id: 602, login: "mallory", state: "CHANGES_REQUESTED", commit_id: head, body: "No mergear: rompe X" });
 await f.command("adopt");
 assert.equal(gh.pull.merged, true, "como en GitHub, el de alguien sin escritura no bloquea el merge");
});
