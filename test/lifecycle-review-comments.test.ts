// #115: con Review por personas en GitHub, sólo son hallazgos los comentarios de los revisores configurados.
// Las notas que OMI deja en el PR (lo que decidió sola) y los comentarios de otros no traban la cadena hasta Land.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workflow, WorkflowV2 } from "../src/harness/model.ts";
import type { LifecycleConfig } from "../src/harness/lifecycle-config.ts";
import { omiAuthored } from "../src/harness/github-findings.ts";
import { REVIEW_MARKER } from "../src/harness/review-comment.ts";
import { LAND_NOTE_RETRY, REVIEW_NOTE_RETRY } from "../src/tui/development-review-comment.ts";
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

type ArtifactFinding = { id: string; severity: "low" | "medium" | "high" | "critical" | "unknown"; message: string; path: string | null; line: number | null };
// Review GHA con un run del workflow configurado y su recibo omi-review-v1, sin red. Sin hallazgos, pasa.
function passingGhaReview(checkout: Parameters<typeof persistGhaReviewRequest>[0], findings: ArtifactFinding[] = []): NonNullable<LifecyclePorts["ghaReview"]> {
 return (state: WorkflowV2, id: string) => {
  const s = enabled(state), op = s.operations.find(o => o.id === id)!, subject = s.subjects.find(x => x.id === op.subjectId)!, workflowSha = "e".repeat(40);
  const request = { repo: s.root.repo, pr: subject.number, headSha: subject.headSha, baseSha: subject.baseSha, correlationId: op.correlationId, createdAfter: new Date(Date.parse(op.history[0]!.at) - 300000).toISOString(), workflow: { id: 7, path: ".github/workflows/claude-review.yml", ref: "main", sha: workflowSha } };
  const run = { id: 1001, workflow_id: 7, path: request.workflow.path, head_sha: workflowSha, head_branch: "main", event: "workflow_dispatch", display_title: `omi-review-v1 PR #${subject.number} ${op.correlationId}`, run_attempt: 1, status: "completed", conclusion: "success", created_at: new Date().toISOString(), repository: { full_name: s.root.repo } };
  let clock = 0;
  return { request, ports: { runner: fakeRunner(), timeoutSeconds: 60, now: () => clock, wait: async () => { clock += 10000; }, signal: AbortSignal.timeout(10000), beforeDispatch: async () => {},
   recordRequest: input => persistGhaReviewRequest(checkout, 42, id, input), listRuns: async () => [run],
   loadArtifact: async () => JSON.stringify({ version: 1, contract: "omi-review-v1", repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: request.baseSha, diffBaseSha: request.baseSha, workflowSha, materialHash: "f".repeat(64), correlationId: request.correlationId, runId: 1001, runAttempt: 1, fileCount: 1, materialComplete: true, state: "complete", verdict: findings.length ? "findings" : "pass", findings }),
   currentSubject: async () => ({ repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: request.baseSha }) } };
 };
}
/** Todo automático con Review por GHA: ningún comentario de GitHub es hallazgo. ada aprueba el HEAD, como pide la rama.
 * `onReview` corre con el id de cada operación Review antes de leer su run; por ejemplo, para sembrar un comentario con su marcador.
 * `onLandPoll` corre en cada sondeo de la espera de Land (#128), con un reloj falso: cada sondeo avanza 20 s sin dormir. */
async function allAutoWithGha(t: Parameters<typeof continuityFixture>[0], findings: ArtifactFinding[] = [], hooks: { onReview?: (operationId: string) => void; onLandPoll?: (poll: number) => void; commentTimeoutMs?: number } = {}) {
 let ports: LifecyclePorts["ghaReview"], clock = 0, polls = 0;
 const landWait: LifecyclePorts["landWait"] = { pollMs: 20_000, limitMs: 30 * 60_000, now: () => clock, sleep: async (ms, signal) => { signal.throwIfAborted(); clock += ms; hooks.onLandPoll?.(++polls); } };
 const fixture = await continuityFixture(t, { historical: true, rules, ...(hooks.commentTimeoutMs ? { commentTimeoutMs: hooks.commentTimeoutMs } : {}), lifecycle: { monotonic: () => clock, landWait, ghaReview: (state, id) => { hooks.onReview?.(id); return ports?.(state, id); } }, change: block => {
  allAuto(block); block.review.provider = { kind: "gha", workflow: "claude-review.yml", ref: "main", contract: "omi-review-v1" };
 } });
 ports = passingGhaReview(fixture.f.checkout, findings);
 fixture.gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: fixture.head, body: "" });
 fixture.gh.comments.push({ id: 702, login: "mallory", body: "No mergear: rompe X" });
 return fixture;
}
const artifactFinding = (id: string, severity: ArtifactFinding["severity"], message: string): ArtifactFinding => ({ id, severity, message, path: "value.cjs", line: 1 });
const reviewNotes = (gh: { notes: string[] }) => gh.notes.filter(note => REVIEW_MARKER.test(note));

// D: un hallazgo low no abre ronda. Queda anotado en el comentario de la Review y la cadena llega al merge.
test("D · Todo automático con Review GHA de sólo hallazgos low: no abre ronda, los anota en un comentario y Land mergea", async t => {
 const { f, gh } = await allAutoWithGha(t, [artifactFinding("L1", "low", "Renombrar la variable"), artifactFinding("L2", "low", "Un comentario poco claro")]);
 await f.command("adopt");
 const s = enabled(await f.state());
 assert.equal(s.budget.roundsUsed, 0, "ninguna ronda"); assert.deepEqual(s.corrections ?? [], []);
 assert.deepEqual(s.ledger.map(x => x.dispositions.at(-1)?.status), ["deferred", "deferred"], "quedan diferidos");
 const notes = reviewNotes(gh);
 assert.equal(notes.length, 1, "un solo comentario: Land lo vuelve a buscar y no lo repite");
 assert.match(notes[0]!, /^<!-- omi-development:review id=review:[0-9a-f-]+ -->\n\*\*Review 1 de OMI · HEAD [0-9a-f]{7}\*\*\n\n2 anotados\.\n/);
 assert.match(notes[0]!, /\| low \| Renombrar la variable \|\n\| low \| Un comentario poco claro \|$/);
 assert.ok(gh.notes.every(note => omiAuthored(note)), "todo lo que OMI publicó lleva su marcador");
 assert.equal(gh.pull.merged, true, "llega al merge");
});

test("D · Review GHA con low + medium: la ronda es sólo por el medium y el comentario los separa", async t => {
 const { f, gh } = await allAutoWithGha(t, [artifactFinding("L1", "low", "Renombrar la variable"), artifactFinding("M1", "medium", "Con la lista vacía devuelve undefined")]);
 await f.command("adopt");
 const state = await f.state(), s = enabled(state);
 assert.deepEqual(s.corrections?.at(-1)?.findings.map(x => x.id.split(":").at(-1)), ["M1"], "la ronda lleva sólo el medium");
 assert.ok(f.prompts.some(p => p === "Corregir 1 hallazgo(s) en el PR #42"), "el sí de la ronda nombra uno");
 assert.equal(state.phase, "implement", "la ronda quedó abierta para el agente");
 assert.match(reviewNotes(gh)[0] ?? "", /\n\n1 a corregir, 1 anotado\.\n\n\*\*A corregir\*\* \(abren una ronda de corrección\)\n[\s\S]*\| medium \| Con la lista vacía devuelve undefined \|\n\n\*\*Anotados\*\* \(severidad baja, no abren ronda\)\n[\s\S]*\| low \| Renombrar la variable \|$/);
 assert.equal(gh.pull.merged, false);
});

// Anotar no autoriza nada: si GitHub falla, se avisa, la cadena sigue y Land lo vuelve a intentar sin duplicarlo.
for (const failure of ["el POST falla", "el POST sale pero se pierde la respuesta", "no se puede leer la cuenta"] as const) test(`D · ${failure}: la cadena sigue, avisa y queda a lo sumo un comentario de la Review`, async t => {
 const { f, gh } = await allAutoWithGha(t, [artifactFinding("L1", "low", "Renombrar la variable")]);
 const handle = gh.handle; let failures = 1;
 gh.handle = (args, input) => {
  if (failure === "no se puede leer la cuenta" && args.at(-1) === "user") return { code: 1, stdout: "HTTP/2.0 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{}" };
  const review = args.includes("POST") && REVIEW_MARKER.test(String(JSON.parse(input ?? "{}").body ?? ""));
  if (failure !== "no se puede leer la cuenta" && review && failures > 0) {
   failures--;
   if (failure === "el POST sale pero se pierde la respuesta") handle(args, input);
   return { code: 1, stdout: "" };
  }
  return handle(args, input);
 };
 await f.command("adopt");
 assert.equal(gh.pull.merged, true, "un fallo al anotar no corta la cadena");
 assert.ok(f.messages.some(m => /^No se pudo anotar en el PR #42 la Review 1 de OMI/.test(m)), f.messages.join("\n"));
 assert.equal(reviewNotes(gh).length, failure === "no se puede leer la cuenta" ? 0 : 1, "sin leer el PR no comenta; si puede, Land lo publica una vez");
});

// Un `gh api` colgado al publicar el comentario de la Review no traba la cadena hasta cerrar la sesión: cada POST tiene
// plazo (15 s; acá 50 ms). Vencido, es un fallo más: avisa y sigue. Ej.: la Review y el reintento de Land vencen y Land mergea.
test("D · el POST del comentario de la Review nunca responde: vence el plazo, avisa y Land mergea", { timeout: 30_000 }, async t => {
 const { f, gh } = await allAutoWithGha(t, [artifactFinding("L1", "low", "Renombrar la variable")], { commentTimeoutMs: 50 });
 const handle = gh.handle; let hung = 0;
 gh.handle = (args, input) => args.includes("POST") && REVIEW_MARKER.test(String(JSON.parse(input ?? "{}").body ?? "")) ? (hung++, { stdout: "", hang: true }) : handle(args, input);
 await f.command("adopt");
 assert.equal(hung, 2, "la Review y el reintento de Land: cada uno vence y la cadena sigue");
 // Cada aviso dice dónde se reintenta, y es cierto: tras la Review, Land; en Land, que acá mergea, nadie.
 assert.deepEqual(f.messages.filter(m => m.startsWith("No se pudo anotar")), [
  "No se pudo anotar en el PR #42 la Review 1 de OMI (GitHub no confirmó el comentario). La cadena sigue y Land lo vuelve a intentar antes de mergear.",
  "No se pudo anotar en el PR #42 la Review 1 de OMI (GitHub no confirmó el comentario). Land sigue sin él; si esta vez no mergea, el próximo /omi-work land lo vuelve a intentar.",
 ]);
 assert.equal(reviewNotes(gh).length, 0);
 assert.equal(gh.pull.merged, true, "un POST colgado no traba Land");
});

// Los dos avisos ponen el reintento después de un punto: cada texto es una oración. Antes, el de Land empezaba en minúscula.
test("D · los textos de reintento del comentario de la Review son oraciones: mayúscula inicial y punto final", () => {
 for (const retry of [REVIEW_NOTE_RETRY, LAND_NOTE_RETRY]) assert.match(retry, /^\p{Lu}[^]*\.$/u, retry);
});

// D con la espera de Land (#128): el reintento del comentario va antes de esperar el CI. Ej.: la Review no pudo publicarlo
// y `cierre` sigue en curso; Land lo publica, recién después espera, y mergea cuando `cierre` pasa a verde.
test("D · Land reintenta el comentario de la Review antes de esperar el CI, y mergea cuando GitHub termina", async t => {
 let gh: Awaited<ReturnType<typeof allAutoWithGha>>["gh"] | undefined, notesAtFirstPoll = -1, polls = 0;
 const fixture = await allAutoWithGha(t, [artifactFinding("L1", "low", "Renombrar la variable")], { onLandPoll: poll => {
  polls = poll;
  if (poll === 1) notesAtFirstPoll = reviewNotes(gh!).length;
  if (poll === 2) { gh!.checks[0]!.status = "completed"; gh!.checks[0]!.conclusion = "success"; gh!.mergeableState = "clean"; }
 } });
 gh = fixture.gh;
 gh.checks[0]!.status = "in_progress"; gh.checks[0]!.conclusion = null; gh.mergeableState = "blocked";
 const handle = gh.handle; let failures = 1;
 gh.handle = (args, input) => args.includes("POST") && REVIEW_MARKER.test(String(JSON.parse(input ?? "{}").body ?? "")) && failures-- > 0 ? { code: 1, stdout: "" } : handle(args, input);
 await fixture.f.command("adopt");
 assert.equal(failures, -1, "la Review falló al publicar y Land lo publicó");
 assert.equal(polls, 2, "Land esperó a `cierre`");
 assert.equal(notesAtFirstPoll, 1, "el comentario ya estaba en el PR al empezar a esperar");
 assert.equal(reviewNotes(gh).length, 1);
 assert.equal(gh.pull.merged, true);
});

// D (M4): el marcador sólo cuenta si el comentario es de la cuenta de OMI. Ej.: mallory copia `<!-- omi-development:review
// id=… -->` de esa Review; OMI igual publica el suyo. Si el comentario ya es de OMI ("author" en el fake), no lo repite.
for (const [who, login] of [["de otra persona", "mallory"], ["de la cuenta de OMI", "author"]] as const) test(`D · ya hay un comentario ${who} con el marcador exacto de la Review: ${login === "author" ? "no lo duplica" : "OMI publica el suyo igual"}`, async t => {
 const seeded = new Set<string>(); let gh: Awaited<ReturnType<typeof allAutoWithGha>>["gh"] | undefined;
 const fixture = await allAutoWithGha(t, [artifactFinding("L1", "low", "Renombrar la variable")], { onReview: id => {
  if (seeded.has(id)) return; seeded.add(id);
  gh!.comments.push({ id: 900 + seeded.size, login, body: `<!-- omi-development:review id=${id} -->\nYa lo anoté yo` });
 } });
 gh = fixture.gh;
 await fixture.f.command("adopt");
 assert.equal(seeded.size, 1, "una sola Review");
 const [id] = seeded, marked = gh.comments.filter(c => REVIEW_MARKER.exec(c.body)?.[1] === id);
 assert.deepEqual(marked.map(c => c.login), login === "author" ? ["author"] : ["mallory", "author"]);
 assert.equal(reviewNotes(gh).length, login === "author" ? 0 : 1, "OMI publica a lo sumo uno, el suyo");
 assert.equal(gh.pull.merged, true);
});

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
