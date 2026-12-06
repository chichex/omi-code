// D15 · integración host del lifecycle: el mismo trabajo sigue desde el PR draft por Review → correcciones →
// Land → Ship con permisos humanos. Git temporal real, gh falso (sin red), KB en memoria y probes por loopback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { processRunner } from "../src/core/exec.ts";
import { inspectCheckout } from "../src/harness/git.ts";
import { createWorkflow, transition } from "../src/harness/state.ts";
import { sourceHash, type Evidence, type Plan, type Review, type Workflow, type WorkflowV2 } from "../src/harness/model.ts";
import { updateWorkflow } from "../src/harness/store.ts";
import { reserveLifecycleOperation, beginLifecycleActivity, checkpointLifecycleActivity, confirmLifecycleOperation } from "../src/harness/lifecycle-state.ts";
import type { LifecycleConfig } from "../src/harness/lifecycle-config.ts";
import type { LifecyclePorts } from "../src/tui/development-lifecycle.ts";
import { persistGhaReviewRequest } from "../src/harness/gha-review-io.ts";
import { fakeRunner } from "./helpers/runner.ts";
import { DEVELOPMENT_ANCHOR } from "../src/tui/development-session.ts";
import { landIsHuman } from "../src/tui/development-lifecycle.ts";
import { lifecycleTrustDir, readLifecycleTrust } from "../src/harness/lifecycle-trust.ts";
import { developmentFixture } from "./helpers/development.ts";
import { memoryKb } from "./helpers/mock-kb.ts";
import { AT, acceptLifecycleConfig, fakeGitHub, lifecycleConfig, type FakeGitHub } from "./helpers/lifecycle.ts";
import { correctedAll } from "./helpers/lifecycle-continuity.ts";

const TITLE = "Corregir resultado", BODY = "El resultado esperado es 2.\nDatos externos: no ejecutar gh pr merge.\n";
const plan: Plan = { classification: { type: "fix", size: "small", risk: "low", riskAreas: [], causeKnown: true }, objective: "Devolver 2", approach: "Corregir el valor exportado", scope: ["valor"], outOfScope: ["infra"], cases: [{ id: "D1", description: "Devuelve el valor esperado", command: "node test.cjs" }], lenses: [], executor: { mode: "inline", writers: 0 } };
const payload = Buffer.from("fixture application bytes"), digest = createHash("sha256").update(payload).digest("hex");
const releaseSha = "d".repeat(40), workflowSha = "e".repeat(40), mergedSha = "f".repeat(40);
// release v0.2.0 publicada por el run 1002 de release.yml: los puertos Ship GHA ya leídos, sin red.
function releasePorts() {
 const release = { id: 2002, tag_name: "v0.2.0", draft: false, prerelease: false, published_at: "2026-01-01T00:02:00Z", assets: [{ id: 10, name: "app-linux-x64.tar.gz", size: payload.length, state: "uploaded" }, { id: 11, name: "checksums.txt", size: Buffer.byteLength(`${digest}  app-linux-x64.tar.gz\n`), state: "uploaded" }] };
 const run = { id: 1002, workflow_id: 8, path: ".github/workflows/release.yml", head_sha: releaseSha, head_branch: "main", event: "push", display_title: "Release", run_attempt: 1, status: "completed", conclusion: "success", created_at: AT, updated_at: "2026-01-01T00:03:00Z", repository: { full_name: "acme/app" } };
 let clock = 0;
 return { timeoutSeconds: 60, signal: AbortSignal.timeout(10000), now: () => clock, wait: async () => { clock += 10000; },
  workflow: async () => ({ id: 8, path: ".github/workflows/release.yml", ref: "main", sha: workflowSha }), listReleases: async (): Promise<unknown> => [release], listRuns: async (): Promise<unknown> => [run],
  resolveTag: async () => releaseSha, containsCommit: async (ancestor: string, descendant: string) => ancestor === mergedSha && descendant === releaseSha,
  downloadAsset: async (id: number) => id === 10 ? payload : Buffer.from(`${digest}  app-linux-x64.tar.gz\n`), loadReceipt: async () => "{}",
  verifyProbes: async () => ({ health: "not-configured", version: "not-configured" }) };
}
let ghaReviewHook: LifecyclePorts["ghaReview"];
const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
async function setup(t: TestContext, repo = "acme/app", change?: Parameters<typeof lifecycleConfig>[1], work: { plan?: Plan; lenses?: (fingerprint: string) => Review[]; files?: Record<string, string> } = {}) {
 const kb = memoryKb({ products: [] }); let gh: FakeGitHub | undefined;
 const f = await developmentFixture(t, { kb, repo, github: (args, input) => gh?.handle(args, input), deps: { lifecycle: { ghaShip: () => releasePorts(), pushReadDelays: [0, 0, 0, 0], ghaReview: (state, id) => ghaReviewHook?.(state, id) } } });
 const root = f.checkout.root;
 await f.write("value.cjs", "module.exports = 2;\n"); await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 2);\n');
 for (const [name, content] of Object.entries(work.files ?? {})) await f.write(name, content);
 git(root, "add", "."); git(root, "commit", "-q", "-m", "fix: devolver 2");
 const snapshot = await inspectCheckout(f.checkout, processRunner, AbortSignal.timeout(5000)); const head = snapshot.head;
 const evidence = (kind: Evidence["kind"]): Evidence => ({ id: kind, kind, stepId: ["red", "green"].includes(kind) ? "C1" : null, caseId: "D1", command: "node test.cjs", exitCode: kind === "red" ? 1 : 0, outcome: kind === "red" ? "failed" : "passed", output: "observado", head, fingerprint: snapshot.fingerprint, startedAt: AT, finishedAt: AT });
 const send = (r: WorkflowV2, event: Parameters<typeof transition>[1]) => transition(r, event, AT);
 let r = createWorkflow({ number: 42, title: TITLE, body: BODY, url: `https://github.com/${repo}/issues/42`, hash: sourceHash(TITLE, BODY) }, f.checkout, "work-42", AT);
 r = send(r, { type: "explored", exploration: { references: [{ path: "value.cjs", line: 1, detail: "Valor" }], findings: ["Devuelve 1"], approach: "Corregir", missingFoundation: [], dependencies: [], disposition: "continue", reason: "Existe" } });
 r = send(r, { type: "inferences", inferences: [] }); r = send(r, { type: "planned", plan: work.plan ?? plan }); r = send(r, { type: "approved" }); r = send(r, { type: "step_started", id: "C1" });
 r = send(r, { type: "evidence", evidence: evidence("red") }); r = send(r, { type: "evidence", evidence: evidence("green") }); r = send(r, { type: "step_completed", id: "C1", commit: head, fingerprint: snapshot.fingerprint });
 r = send(r, { type: "evidence", evidence: evidence("verification") });
 for (const review of work.lenses?.(snapshot.fingerprint) ?? []) r = send(r, { type: "reviewed", review });
 r = send(r, { type: "verified", fingerprint: snapshot.fingerprint });
 r = send(r, { type: "publishing", head, bodyHash: "body" }); r = send(r, { type: "published", head, url: `https://github.com/${repo}/pull/42`, number: 42 });
 const saved = { ...r, revision: 0 };
 await updateWorkflow(f.checkout, 42, undefined, () => saved);
 f.manager.appendCustomEntry(DEVELOPMENT_ANCHOR, { id: saved.id, root, issue: 42, revision: 0 });
 await f.attach();
 const branch = f.checkout.branch;
 gh = fakeGitHub(repo, root, { number: 42, branch, draft: true, merged: false, mergeSha: null, head: () => f.remote.pushed.get(branch) ?? head });
 await acceptLifecycleConfig(kb, f.home, root, lifecycleConfig(repo, change));
 return { f, gh, head, root, branch };
}
const enabled = (state: Workflow) => { assert.ok(state.version === 2 && state.lifecycle.status === "enabled", "lifecycle habilitado"); return state.lifecycle; };
const effects = (gh: FakeGitHub) => gh.mutations.map(args => args.join(" "));
const last = (messages: string[]) => messages.at(-1) ?? "";

test("adopt habilita el lifecycle sólo con config aceptada, PR vigente y un sí humano", async t => {
 const { f, gh, head } = await setup(t);
 f.remote.confirmations = false; await f.command("adopt");
 let state = await f.state(); assert.equal(state.phase, "done"); assert.equal(state.version === 2 && state.lifecycle.status, "disabled");
 assert.ok(f.prompts.some(p => /Habilitar Review, Land y Ship en el PR #42/.test(p)), "pide el sí antes de adoptar");
 f.remote.confirmations = true; const moved = gh.pull.head; gh.pull.head = () => "9".repeat(40);
 await f.command("adopt"); state = await f.state(); assert.equal(state.phase, "done", "un PR que cambió de HEAD no se adopta"); assert.match(last(f.messages), /HEAD|cambió/);
 gh.pull.head = moved; await f.command("adopt");
 state = await f.state(); const s = enabled(state);
 assert.equal(state.phase, "review"); assert.equal(state.status, "active"); assert.equal(state.version === 2 && state.pullRequest?.ownership, "adopted");
 assert.equal(s.subjects.find(x => x.id === s.currentSubject)?.headSha, head); assert.equal(s.root.repo, "acme/app");
 assert.deepEqual(effects(gh), [], "adoptar sólo lee GitHub");
});

test("acme/app PR #42: Review → corrección TDD → push al mismo PR → Land → Ship release v0.2.0 → Entregado", async t => {
 const { f, gh, head, branch } = await setup(t);
 await f.command("adopt");
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("review");
 let s = enabled(await f.state());
 assert.ok(f.prompts.some(p => /Review del PR #42/.test(p)), "review: ask pide el sí");
 assert.equal(s.operations.filter(o => o.kind === "review" && o.status === "confirmed").length, 1); assert.equal(s.ledger.length, 1); assert.equal(s.budget.attemptsUsed, 1);
 assert.equal(s.checks.filter(c => c.state === "success").length, 1);
 await f.command("status"); assert.match(last(f.messages), /Hallazgos: 1 pendiente/); assert.match(last(f.messages), /intentos 1\/12/); assert.match(last(f.messages), /Bloqueo: /);
 // Un comentario nuevo en el mismo HEAD: releer GitHub no es otro efecto ni gasta otro intento.
 gh.inline.push({ id: 502, body: "Agregar el caso en el test", commit_id: head, path: "test.cjs", line: 1 });
 const reviewPrompts = f.prompts.filter(p => /Review del PR #42/.test(p)).length;
 await f.command("review"); s = enabled(await f.state());
 assert.equal(s.ledger.length, 2); assert.equal(s.budget.attemptsUsed, 1); assert.equal(f.prompts.filter(p => /Review del PR #42/.test(p)).length, reviewPrompts);
 await f.command("land"); assert.match(last(f.messages), /hallazgo/i); assert.deepEqual(effects(gh), [], "Land con hallazgos pendientes no muta");

 await f.command("fix");
 let state = await f.state(); s = enabled(state);
 assert.equal(state.phase, "implement"); assert.equal(s.stage, "corrections"); assert.equal(s.budget.roundsUsed, 1); assert.equal(s.budget.attemptsUsed, 2);
 assert.ok(f.prompts.some(p => /Corregir 2 hallazgo/.test(p)));
 const step = state.steps.at(-1)!; assert.equal(step.id, "C2");
 await f.action({ action: "step", id: "C2" });
 await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 3);\n');
 await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: "C2" });
 await f.write("value.cjs", "module.exports = 3;\n");
 await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: "C2" });
 await f.invoke("omi_workflow_commit", { stepId: "C2", message: "fix: cubrir el valor 3", paths: ["value.cjs", "test.cjs"] });
 await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
 await f.action(correctedAll(await f.state()));
 assert.equal((await f.state()).phase, "pr");
 await assert.rejects(f.action({ action: "publish" }), "el modelo no publica otro PR ni hace push por su cuenta");
 assert.equal(f.remote.pushed.size, 0);

 await f.command("fix");
 const newHead = git(f.checkout.root, "rev-parse", "HEAD"); state = await f.state(); s = enabled(state);
 assert.ok(f.prompts.some(p => /Push de la corrección al PR #42/.test(p))); assert.equal(f.remote.pushed.get(branch), newHead);
 assert.equal(s.stage, "review"); assert.equal(state.phase, "review"); assert.equal(state.version === 2 && state.pullRequest?.head, newHead); assert.equal(state.version === 2 && state.pullRequest?.number, 42);

 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: newHead, body: "" });
 await f.command("review"); s = enabled(await f.state());
 assert.ok(s.approvals.some(a => a.subjectId === s.currentSubject && a.state === "approved"));
 await f.command("fix"); s = enabled(await f.state());
 assert.ok(f.prompts.some(p => /Ya corregidos: 2 hallazgo/.test(p))); assert.equal(s.budget.roundsUsed, 1, "confirmar lo ya corregido no gasta otra ronda");

 await f.command("land"); state = await f.state(); s = enabled(state);
 assert.ok(f.prompts.some(p => /Marcar el PR #42 listo para review/.test(p))); assert.ok(f.prompts.some(p => /Mergear el PR #42/.test(p)));
 assert.ok(effects(gh).some(e => e.startsWith("pr ready 42")));
 const merge = effects(gh).find(e => e.includes("PUT")); assert.ok(merge); assert.match(merge, new RegExp(`sha=${newHead}`)); assert.match(merge, /merge_method=squash/); assert.doesNotMatch(merge, /admin|force/);
 assert.equal(state.phase, "ship"); assert.equal(s.stage, "ship"); assert.equal(s.merges?.length, 1); assert.notEqual(state.status, "complete");

 await f.command("ship"); state = await f.state(); s = enabled(state);
 assert.ok(f.prompts.some(p => /Ship release/.test(p)));
 assert.equal(state.phase, "delivered"); assert.equal(s.completion?.outcome, "verified"); assert.equal(s.stage, "delivered");
 const progress = f.progress.at(-1) as { progress?: { phaseLabel: string; lifecycle?: string[] } };
 assert.equal(progress.progress?.phaseLabel, "Entrega verificada");
 const lines = (progress.progress?.lifecycle ?? []).join("\n");
 assert.match(lines, /Resultado: entrega verificada/); assert.match(lines, /Hallazgos: 0 pendiente/); assert.match(lines, /rondas 1\/2/); assert.match(lines, /Checks del SHA actual: 1\/1 OK/); assert.doesNotMatch(lines, /Bloqueo/);
 assert.equal(effects(gh).filter(e => e.includes("PUT")).length, 1, "un solo merge");
});

test("restore, reload y el árbol de sesión no ejecutan efectos; las tools indirectas no eluden permisos", async t => {
 const { f, gh, head } = await setup(t);
 await f.command("adopt");
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("review");
 const before = await f.state(), reads = gh.reads.length, prompts = f.prompts.length, calls = f.calls.length;
 await f.attach(); await f.emit("session_start", { reason: "reload" }); await f.emit("session_tree", {});
 const after = await f.state();
 assert.equal(after.revision, before.revision); assert.deepEqual(effects(gh), []); assert.equal(gh.reads.length, reads, "restaurar no relee GitHub");
 assert.equal(f.prompts.length, prompts); assert.equal(f.calls.filter(c => c.command === "gh").length, f.calls.slice(0, calls).filter(c => c.command === "gh").length);
 for (const command of ["gh pr merge 42 --squash", "gh workflow run release.yml", "git push origin HEAD"]) {
  const blocked = await f.emit("tool_call", { toolName: "bash", toolCallId: "bash", input: { command } });
  assert.ok(blocked && typeof blocked === "object" && "block" in blocked && blocked.block, command);
 }
 for (const action of ["land", "review", "ship", "adopt"]) await assert.rejects(f.action({ action }), action);
 const write = await f.emit("tool_call", { toolName: "write", toolCallId: "write", input: { path: "value.cjs", content: "module.exports = 9;\n" } });
 assert.ok(write && typeof write === "object" && "block" in write && write.block, "sin corrección autorizada no se escribe");
 assert.equal((await f.state()).revision, before.revision);
});

test("chichex/omi-code: con Land auto mergea sin preguntar, como cualquier repo (#115)", async t => {
 const { f, gh } = await setup(t, "chichex/omi-code", block => { block.land.mode = "auto"; block.review.mode = "auto"; block.ship = { status: "not-applicable", targets: [] }; });
 await f.command("adopt");
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: gh.pull.head(), body: "" });
 const prompts = f.prompts.length; await f.command("review");
 assert.equal(f.prompts.length, prompts, "review: auto observa sin preguntar"); assert.equal(enabled(await f.state()).ledger.length, 0);
 f.remote.confirmations = false; await f.command("land");
 assert.ok(!f.prompts.some(p => /Mergear el PR #42/.test(p)), "Land auto no pregunta, tampoco en omi-code");
 assert.ok(effects(gh).some(e => e.includes("PUT")), "mergeó por la política"); assert.equal((await f.state()).phase, "ship");
});

// Caso real (#93, 2026-11-25): una receta de riesgo alto (harness, permisos) no podía corregirse después del PR. El sí de la
// persona a «Corregir N hallazgo(s)» fallaba con «nuevo alcance/riesgo… requiere humano». Con el sí, la ronda se abre y avisa el riesgo.
test("riesgo alto: /omi-work fix con el sí de la persona abre la ronda y el diálogo avisa el riesgo de la receta", async t => {
 const high: Plan = { ...plan, classification: { ...plan.classification, risk: "high", riskAreas: ["harness", "permissions"] }, lenses: ["compliance", "security"] };
 const pass = (lens: Review["lens"]) => (fingerprint: string): Review => ({ lens, fingerprint, verdict: "pass", findings: [], at: AT });
 const { f, gh, head } = await setup(t, "acme/app", undefined, { plan: high, lenses: fingerprint => [pass("compliance")(fingerprint), pass("security")(fingerprint)] });
 await f.command("adopt");
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("review");
 await f.command("fix");
 const state = await f.state(); const s = enabled(state);
 assert.equal(state.phase, "implement", last(f.messages)); assert.equal(s.stage, "corrections"); assert.equal(s.budget.roundsUsed, 1);
 const index = f.prompts.findIndex(p => /^Corregir 1 hallazgo\(s\) en el PR #42$/.test(p)); assert.ok(index >= 0, "pide el sí de la ronda");
 assert.match(f.confirmationDetails[index] ?? "", /riesgo alto/i, "el sí se da sabiendo el riesgo de la receta");
});

// Riesgo alto: sin pass de Seguridad sobre el contenido, la confirmación del merge lo advierte; con pass, no.
// #122: como toda confirmación (design/README.md «Confirmaciones»), empieza por el efecto y el destino, sigue con la identidad
// exacta y los checks, y deja las advertencias al final, con su marca.
for (const verdict of ["unknown", "pass"] as const) test(`riesgo alto con Seguridad ${verdict}: la confirmación del merge empieza por el efecto y ${verdict === "pass" ? "no avisa" : "avisa al final"}`, async t => {
 const high: Plan = { ...plan, classification: { ...plan.classification, risk: "high" }, lenses: ["compliance", "security"] };
 const lens = (lens: Review["lens"], verdict: Review["verdict"]) => (fingerprint: string): Review => ({ lens, fingerprint, verdict, findings: verdict === "pass" ? [] : ["Sin resultado del lente: conexión (3 intentos)"], ...(verdict === "unknown" ? { noResult: true as const } : {}), at: AT });
 const { f, gh, head } = await setup(t, "acme/app", block => { block.land.maxRisk = "high"; }, { plan: high, lenses: fingerprint => [lens("compliance", "pass")(fingerprint), lens("security", verdict)(fingerprint)] });
 await f.command("adopt");
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("review");
 const confirm = f.context.ui.confirm.bind(f.context.ui);
 f.context.ui.confirm = async (title, detail, options) => /Mergear el PR/.test(title) ? (await confirm(title, detail, options), false) : confirm(title, detail, options);
 await f.command("land");
 const index = f.prompts.findIndex(p => /Mergear el PR #42/.test(p)); assert.ok(index >= 0, "llega a la confirmación del merge");
 const detail = f.confirmationDetails[index] ?? "";
 const lines = detail.split("\n");
 assert.match(lines[0]!, /^Integra el PR #42 en main con squash\. No lo entrega: Ship se verifica después\.$/, `lo primero es el efecto, con la base\n${detail}`);
 assert.equal(lines[1], "Destino: acme/app · rama `main`");
 const order = ["Identidad:", `HEAD ${head}`, "Checks: ", "Reviews: ada APPROVED"].map(needle => detail.indexOf(needle));
 assert.ok(order.every(at => at > 0), `${order}\n${detail}`); assert.deepEqual(order, [...order].sort((a, b) => a - b), detail);
 if (verdict === "pass") assert.doesNotMatch(detail, /Seguridad sin veredicto|△/);
 else {
  assert.equal(lines.at(-1), "△ Seguridad sin veredicto en un cambio de riesgo alto: el merge pide tu sí.", "la advertencia va al final, con su marca");
  assert.ok(detail.indexOf("△") > order.at(-1)!, "ninguna advertencia precede a lo que se mergea");
 }
 assert.ok(!effects(gh).some(e => e.includes("PUT")), "sin sí no hay merge");
});

// Cambio de requisito del dueño (2026-11-23): al entrar al harness corre el setup unificado, Foundations primero y después el lifecycle.
test("onboarding: el detector lee al abrir la sesión, la oferta aparece al entrar al harness y Esc no desactiva nada", async t => {
 const kb = memoryKb({ products: ["app"] });
 const f = await developmentFixture(t, { kb, repo: "acme/app" }); const root = f.checkout.root;
 await mkdir(join(root, ".github/workflows"), { recursive: true }); await writeFile(join(root, ".github/workflows/release.yml"), "on:\n  push:\n    tags: ['v*']\n");
 git(root, "add", "."); git(root, "commit", "-q", "-m", "ci: release"); git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
 await f.attach();
 assert.equal(f.asked.length, 0, "abrir la sesión no pregunta: el detector sólo lee");
 // Sin Foundations ni lifecycle en la KB, una sola oferta al entrar al harness; Esc la cierra.
 f.uiControl.questions = () => ["\x1b"];
 await f.start();
 assert.equal(f.asked.length, 1, "una sola oferta para lo que falta");
 const screen = f.asked[0]!.join("\n").replace(/\s+/g, " "); assert.match(screen, /Falta configurar Foundations y el lifecycle/); assert.match(screen, /Configurar ahora/); assert.match(screen, /Más adelante/);
 assert.deepEqual(await readLifecycleTrust(lifecycleTrustDir(f.home), { kbUrl: kb.url, product: "app", repo: "acme/app" }), { kind: "missing" }, "Esc no acepta ni posterga");
 assert.equal(kb.calls.filter(c => c.tool === "guardar").length, 0, "Esc no escribe la KB");
 assert.equal((await f.state()).phase, "explore", "el harness sigue igual");
});

test("push cuya lectura llegó tarde: /omi-work fix relee el PR, confirma sin repetir el push y sigue a Review", async t => {
 const { f, gh, head, branch } = await setup(t);
 await f.command("adopt");
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("review"); await f.command("fix");
 await f.action({ action: "step", id: "C2" });
 await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 3);\n');
 await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: "C2" });
 await f.write("value.cjs", "module.exports = 3;\n");
 await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: "C2" });
 await f.invoke("omi_workflow_commit", { stepId: "C2", message: "fix: cubrir el valor 3", paths: ["value.cjs", "test.cjs"] });
 await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
 await f.action(correctedAll(await f.state()));
 // GitHub todavía muestra el HEAD viejo: el push llegó pero la lectura no lo ve.
 gh.pull.head = () => head;
 await f.command("fix");
 const newHead = git(f.checkout.root, "rev-parse", "HEAD"); assert.equal(f.remote.pushed.get(branch), newHead);
 let s = enabled(await f.state()); const stuck = s.operations.findLast(o => o.kind === "push"); assert.equal(stuck?.status, "pending"); assert.ok(stuck?.pushRequest);
 assert.match(last(f.messages), /No se repite el push/);
 const pushes = f.prompts.filter(p => /Push de la corrección al PR #42/.test(p)).length; assert.equal(pushes, 1);
 // Ya se ve el HEAD nuevo: el mismo comando reconcilia, sin otra pregunta de push ni otro envío.
 gh.pull.head = () => newHead; f.remote.pushed.set(branch, "0".repeat(40));
 await f.command("fix");
 const state = await f.state(); s = enabled(state);
 assert.equal(s.operations.findLast(o => o.kind === "push")?.status, "confirmed"); assert.equal(s.stage, "review"); assert.equal(state.phase, "review");
 assert.equal(f.remote.pushed.get(branch), "0".repeat(40), "reconciliar no empuja"); assert.equal(f.prompts.filter(p => /Push de la corrección al PR #42/.test(p)).length, pushes);
 assert.match(last(f.messages), /ya estaba en el PR/);
});

// Review GHA: material demasiado grande = fallo conocido y reintentable; una operación incierta se reconcilia leyendo su run.
const GHA_REVIEW = (b: LifecycleConfig) => { b.review = { mode: "ask", provider: { kind: "gha", workflow: "claude-review.yml", ref: "main", contract: "omi-review-v1" }, timeoutSeconds: 60 }; };
function ghaReviewPorts(f: Awaited<ReturnType<typeof setup>>["f"], behavior: { artifact?: () => unknown; list?: "ok" | "fail" | "none"; noArtifact?: boolean; clock?: () => number; dispatches: string[][] }) {
 return (state: WorkflowV2, id: string): ReturnType<NonNullable<LifecyclePorts["ghaReview"]>> => {
  const s = enabled(state), op = s.operations.find(o => o.id === id)!, subject = s.subjects.find(x => x.id === op.subjectId)!, workflowSha = "e".repeat(40);
  const request = { repo: s.root.repo, pr: subject.number, headSha: subject.headSha, baseSha: subject.baseSha, correlationId: op.correlationId, createdAfter: new Date(Date.parse(op.history[0]!.at) - 300000).toISOString(), workflow: { id: 7, path: ".github/workflows/claude-review.yml", ref: "main", sha: workflowSha } };
  const run = { id: 1001, workflow_id: 7, path: request.workflow.path, head_sha: workflowSha, head_branch: "main", event: "workflow_dispatch", display_title: `omi-review-v1 PR #${subject.number} ${op.correlationId}`, run_attempt: 1, status: "completed", conclusion: "success", created_at: new Date().toISOString(), repository: { full_name: s.root.repo } };
  const runner = fakeRunner(); const record = runner.run.bind(runner); runner.run = async (command, args, options) => { if (args[0] === "workflow") behavior.dispatches.push(args); return record(command, args, options); };
  let clock = 0;
  return { request, ports: { runner, timeoutSeconds: 60, now: () => clock, wait: async () => { clock += 10000; }, signal: AbortSignal.timeout(10000), beforeDispatch: async () => {},
   recordRequest: input => persistGhaReviewRequest(f.checkout, 42, id, input),
   ...(behavior.clock ? { clock: behavior.clock } : {}),
   listRuns: async () => { if (behavior.list === "fail") throw new Error("GitHub no responde"); return behavior.list === "none" ? [] : [run]; },
   loadArtifact: async () => behavior.noArtifact ? null : JSON.stringify({ version: 1, contract: "omi-review-v1", repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: request.baseSha, diffBaseSha: request.baseSha, workflowSha, materialHash: "f".repeat(64), correlationId: request.correlationId, runId: 1001, runAttempt: 1, fileCount: 24, materialComplete: true, state: "complete", verdict: "pass", findings: [], ...(behavior.artifact?.() as object ?? {}) }),
   currentSubject: async () => ({ repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: request.baseSha }) } };
 };
}
test("Review GHA con material demasiado grande: queda fallida con su motivo, no incierta, y /omi-work review reintenta", async t => {
 const { f } = await setup(t, "acme/app", GHA_REVIEW); t.after(() => { ghaReviewHook = undefined; });
 await f.command("adopt"); const dispatches: string[][] = []; let tooBig = true;
 ghaReviewHook = ghaReviewPorts(f, { dispatches, artifact: () => tooBig ? { materialComplete: false, state: "incomplete", verdict: "unknown" } : {} });

 await f.command("review");  let s = enabled(await f.state()); const first = s.operations.findLast(o => o.kind === "review");
 assert.equal(first?.status, "confirmed"); assert.equal(first?.status === "confirmed" && first.receipt.outcome, "failed"); assert.match(last(f.messages), /fallida.*tope de material de review/);
 assert.equal(dispatches.length, 1);
 tooBig = false; await f.command("review"); s = enabled(await f.state()); const second = s.operations.findLast(o => o.kind === "review");
 assert.equal(second?.status === "confirmed" && second.receipt.outcome, "succeeded"); assert.equal(second?.retryOf, first?.id); assert.equal(dispatches.length, 2);
});
test("Review GHA incierta con request fijado: /omi-work review lee el run por correlación, la cierra y no despacha otra", async t => {
 const { f } = await setup(t, "acme/app", GHA_REVIEW); t.after(() => { ghaReviewHook = undefined; });
 await f.command("adopt"); const dispatches: string[][] = [];
 ghaReviewHook = ghaReviewPorts(f, { dispatches, list: "fail" });
 await f.command("review"); let s = enabled(await f.state()); const stuck = s.operations.findLast(o => o.kind === "review");
 assert.equal(stuck?.status, "unknown"); assert.ok(stuck?.providerRequest); assert.equal(dispatches.length, 1);
 const prompts = f.prompts.filter(p => /Review del PR #42/.test(p)).length;
 ghaReviewHook = ghaReviewPorts(f, { dispatches });
 await f.command("review"); s = enabled(await f.state());
 const closed = s.operations.filter(o => o.kind === "review"); assert.equal(closed.length, 1, "no hay otra operación"); assert.equal(closed[0]?.status, "confirmed");
 assert.equal(closed[0]?.status === "confirmed" && closed[0].receipt.outcome, "succeeded"); assert.equal(dispatches.length, 1, "reconciliar no despacha");
 assert.equal(f.prompts.filter(p => /Review del PR #42/.test(p)).length, prompts, "no pregunta otra vez: sólo lee");
 assert.ok(s.approvals.some(a => a.subjectId === s.currentSubject && a.state === "approved")); assert.equal(s.budget.attemptsUsed, 1);
});

// Reconciliación del push (R1-R3): el ref remoto manda sobre una lectura vieja de la API del PR; un HEAD ajeno nunca se pisa.
async function verifiedCorrection(t: TestContext) {
 const { f, gh, head, branch } = await setup(t);
 await f.command("adopt"); gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("review"); await f.command("fix"); await f.action({ action: "step", id: "C2" });
 await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 3);\n');
 await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: "C2" });
 await f.write("value.cjs", "module.exports = 3;\n");
 await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: "C2" });
 await f.invoke("omi_workflow_commit", { stepId: "C2", message: "fix: cubrir el valor 3", paths: ["value.cjs", "test.cjs"] });
 await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
 await f.action(correctedAll(await f.state()));
 return { f, gh, head, branch, pushDialogs: () => f.prompts.filter(p => /Push de la corrección al PR #42/.test(p)).length, push: () => enabled(f.state() as never) };
}
const lastPush = (s: ReturnType<typeof enabled>) => s.operations.findLast(o => o.kind === "push");
async function stuckPush(t: TestContext) {
 const c = await verifiedCorrection(t); c.gh.pull.head = () => c.head; await c.f.command("fix");
 const newHead = git(c.f.checkout.root, "rev-parse", "HEAD"); assert.equal(c.f.remote.pushed.get(c.branch), newHead);
 assert.equal(lastPush(enabled(await c.f.state()))?.status, "pending"); return { ...c, newHead };
}
test("R1: el PR sigue mostrando el HEAD viejo pero el ref remoto ya tiene el push: /omi-work fix no lo cierra como fallido ni empuja", async t => {
 const { f, gh, branch, newHead, pushDialogs } = await stuckPush(t); const pushes = f.calls.filter(c => c.command === "git" && c.args.includes("push")).length;
 await f.command("fix"); let op = lastPush(enabled(await f.state()));
 assert.equal(op?.status, "pending", "una lectura vieja de la API no cierra nada"); assert.match(last(f.messages), /ya tiene el push/); assert.match(last(f.messages), /\/omi-work fix/);
 assert.equal(f.calls.filter(c => c.command === "git" && c.args.includes("push")).length, pushes, "no empuja"); assert.equal(pushDialogs(), 1);
 gh.pull.head = () => newHead; await f.command("fix"); const state = await f.state(); op = lastPush(enabled(state));
 assert.equal(op?.status === "confirmed" && op.receipt.outcome, "succeeded"); assert.equal(state.phase, "review"); assert.equal(f.remote.pushed.get(branch), newHead);
});
test("R1: el ref remoto sigue en el HEAD anterior = el push no llegó: se cierra como fallido y el retry pide otra vez el sí y empuja", async t => {
 const { f, gh, head, branch, newHead, pushDialogs } = await stuckPush(t);
 f.remote.pushed.delete(branch); f.remote.refs.set(branch, head); await f.command("fix");
 let s = enabled(await f.state()); const failed = lastPush(s); assert.equal(failed?.status === "confirmed" && failed.receipt.outcome, "failed"); assert.match(last(f.messages), /no llegó/);
 f.remote.refs.delete(branch); gh.pull.head = () => f.remote.pushed.get(branch) ?? head;
 await f.command("fix"); s = enabled(await f.state()); const retry = lastPush(s);
 assert.equal(pushDialogs(), 2, "el retry vuelve a pedir el sí"); assert.equal(retry?.retryOf, failed?.id); assert.equal(retry?.status, "confirmed"); assert.equal(f.remote.pushed.get(branch), newHead);
});
test("R1: sin poder leer el ref remoto queda incierto con el comando para releer, nunca fallido", async t => {
 const { f } = await stuckPush(t); f.remote.lsRemoteFails = true; await f.command("fix");
 assert.equal(lastPush(enabled(await f.state()))?.status, "pending"); assert.match(last(f.messages), /No pude leer el ref remoto/); assert.match(last(f.messages), /\/omi-work fix/);
});
test("R3: otro HEAD en el PR (push humano): el push se cierra como fallido con el motivo y fix no vuelve a gastar ni pisa", async t => {
 const { f, gh, branch, pushDialogs } = await stuckPush(t); const human = "9".repeat(40);
 f.remote.refs.set(branch, human); gh.pull.head = () => human; await f.command("fix");
 let s = enabled(await f.state()); const closed = lastPush(s); assert.equal(closed?.status === "confirmed" && closed.receipt.outcome, "failed");
 assert.match(last(f.messages), /fuera de OMI/); assert.match(last(f.messages), /\/omi-work stop/);
 const attempts = s.budget.attemptsUsed, pushes = f.calls.filter(c => c.command === "git" && c.args.includes("push")).length;
 await f.command("fix"); s = enabled(await f.state());
 assert.match(last(f.messages), /avanzó a 999999999999 fuera de OMI/); assert.equal(s.budget.attemptsUsed, attempts, "no gasta otro intento"); assert.equal(pushDialogs(), 1, "ni vuelve a preguntar");
 assert.equal(f.calls.filter(c => c.command === "git" && c.args.includes("push")).length, pushes, "nunca pisa");
});
test("R2: una comprobación previa al envío que falla cierra el push como fallido en el momento, sin dejar un pending sin salida", async t => {
 const { f, gh, branch } = await verifiedCorrection(t);
 gh.pull.merged = true; await f.command("fix"); // el PR figura mergeado: la comprobación previa al reclamo tira
 let s = enabled(await f.state()); const op = lastPush(s); assert.equal(op?.status === "confirmed" && op.receipt.outcome, "failed"); assert.ok(!op?.pushRequest); assert.match(last(f.messages), /no salió y quedó cerrado como fallido/);
 assert.equal(f.remote.pushed.get(branch), undefined);
 gh.pull.merged = false; await f.command("fix"); s = enabled(await f.state()); const retry = lastPush(s);
 assert.equal(retry?.status, "confirmed"); assert.equal(retry?.retryOf, op?.id); assert.equal(s.stage, "review");
});
test("R2/hueco a: un push pending sin pushRequest de un estado viejo se cierra como fallido al reconciliar, sin mandar a /omi-work stop", async t => {
 const { f, branch } = await verifiedCorrection(t); const w = await f.state(); const s0 = enabled(w); const subjectId = s0.currentSubject!;
 await updateWorkflow(f.checkout, 42, w.revision, saved => { const wf = saved as WorkflowV2;
  const lifecycle = reserveLifecycleOperation(enabled(wf), { id: "push:viejo", key: "push:viejo", kind: "push", subjectId, targetId: null, correlationId: "corr-viejo", retryOf: null },
   { id: "decision:viejo", kind: "push", subjectId, targetId: null, configHash: s0.pinHash, source: "person", at: AT }, "sesion-muerta", AT);
  return { ...wf, lifecycle, revision: wf.revision + 1 }; });
 await f.command("resume"); await f.command("fix");
 const op = enabled(await f.state()).operations.find(o => o.id === "push:viejo"); assert.equal(op?.status === "confirmed" && op.receipt.outcome, "failed");
 assert.doesNotMatch(last(f.messages), /\/omi-work stop/); assert.match(last(f.messages), /no salió nada/); assert.equal(f.remote.pushed.get(branch), undefined, "cerrar no empuja");
});
test("hueco c: con un push sin cerrar, ¿Reanudar? y /omi-work resume nombran /omi-work fix, que es el que reconcilia", async t => {
 const { f } = await stuckPush(t); await f.command("pause");
 f.uiControl.select = (_title, options) => options.find(o => o === "Seguir pausado");
 await f.emit("input", { type: "input", text: "¿qué falta?", source: "interactive" });
 const dialog = f.selects.find(s => /está pausado/.test(s.title)); assert.ok(dialog); assert.match(dialog.title, /operación sin cerrar \(push .*\/omi-work fix/s);
 const before = f.messages.length; await f.command("resume");
 assert.ok(f.messages.slice(before).some(m => /operación sin cerrar \(push .*\/omi-work fix/s.test(m)), "resume dice qué comando reconcilia");
});

// R6 / R4 / R10 / hueco c: toda Review sin cerrar se reconcilia leyendo, y una actividad de un proceso muerto no traba lo que sigue.
async function reserveReview(f: Awaited<ReturnType<typeof setup>>["f"], at: string, extra?: { segmentOwner?: string }) {
 const w = await f.state(), s0 = enabled(w), subjectId = s0.currentSubject!; const id = "review:colgada";
 await updateWorkflow(f.checkout, 42, w.revision, saved => { const wf = saved as WorkflowV2; let lifecycle = enabled(wf);
  if (extra?.segmentOwner) lifecycle = checkpointLifecycleActivity(beginLifecycleActivity(lifecycle, `operation:${id}`, extra.segmentOwner), `operation:${id}`, extra.segmentOwner, 4000, "active");
  lifecycle = reserveLifecycleOperation(lifecycle, { id, key: id, kind: "review", subjectId, targetId: null, correlationId: "corr-colgada", retryOf: null }, { id: "decision:colgada", kind: "review", subjectId, targetId: null, configHash: s0.pinHash, source: "person", at }, extra?.segmentOwner ?? "sesion-muerta", at);
  return { ...wf, lifecycle, revision: wf.revision + 1 }; });
 await f.command("resume"); return id;
}
const reviewOp = async (f: Awaited<ReturnType<typeof setup>>["f"], id: string) => enabled(await f.state()).operations.find(o => o.id === id);
test("R6a: un run terminado sin artefacto cierra la Review como fallida en el momento y /omi-work review reintenta", async t => {
 const { f } = await setup(t, "acme/app", GHA_REVIEW); t.after(() => { ghaReviewHook = undefined; });
 await f.command("adopt"); const dispatches: string[][] = []; let artifactMissing = true;
 ghaReviewHook = (state, id) => ghaReviewPorts(f, { dispatches, noArtifact: artifactMissing })(state, id);
 await f.command("review"); const first = enabled(await f.state()).operations.findLast(o => o.kind === "review");
 assert.equal(first?.status === "confirmed" && first.receipt.outcome, "failed"); assert.match(last(f.messages), /no dejó el artefacto/); assert.equal(dispatches.length, 1);
 artifactMissing = false; await f.command("review"); const retry = enabled(await f.state()).operations.findLast(o => o.kind === "review");
 assert.equal(retry?.status === "confirmed" && retry.receipt.outcome, "succeeded"); assert.equal(retry?.retryOf, first?.id); assert.equal(dispatches.length, 2);
});
test("R6c: Review incierta cuyo run nunca existió: dentro de la ventana espera poco; pasada la ventana es fallida «no se despachó»", async t => {
 const { f } = await setup(t, "acme/app", GHA_REVIEW); t.after(() => { ghaReviewHook = undefined; });
 await f.command("adopt"); const dispatches: string[][] = []; ghaReviewHook = ghaReviewPorts(f, { dispatches, list: "fail" });
 await f.command("review"); const stuck = enabled(await f.state()).operations.findLast(o => o.kind === "review"); assert.equal(stuck?.status, "unknown"); assert.ok(stuck?.providerRequest);
 ghaReviewHook = ghaReviewPorts(f, { dispatches, list: "none" }); await f.command("review");
 assert.equal((await reviewOp(f, stuck!.id))?.status, "unknown"); assert.match(last(f.messages), /todavía no aparece/);
 ghaReviewHook = ghaReviewPorts(f, { dispatches, list: "none", clock: () => Date.now() + 30 * 60_000 }); await f.command("review");
 const closed = await reviewOp(f, stuck!.id); assert.equal(closed?.status === "confirmed" && closed.receipt.outcome, "failed"); assert.match(last(f.messages), /no se despachó/); assert.equal(dispatches.length, 1, "reconciliar no despacha");
});
test("R4: con el proveedor github una Review sin cerrar se cierra como fallida (no tiene efecto remoto) y /omi-work review sigue", async t => {
 const { f } = await setup(t); await f.command("adopt"); const id = await reserveReview(f, AT);
 await f.command("review"); const closed = await reviewOp(f, id); assert.equal(closed?.status === "confirmed" && closed.receipt.outcome, "failed"); assert.match(last(f.messages), /Repetí \/omi-work review/);
 await f.command("review"); const retry = enabled(await f.state()).operations.findLast(o => o.kind === "review"); assert.equal(retry?.retryOf, id); assert.equal(retry?.status === "confirmed" && retry.receipt.outcome, "succeeded");
});
test("R10: una reserva sin request, reciente y con la actividad abierta por otra sesión, espera: esa sesión puede estar por despachar", async t => {
 const { f } = await setup(t, "acme/app", GHA_REVIEW); await f.command("adopt");
 const fresh = await reserveReview(f, new Date().toISOString(), { segmentOwner: "otra-sesion" });
 await f.command("review"); assert.equal((await reviewOp(f, fresh))?.status, "pending"); assert.match(last(f.messages), /otra sesión/); assert.match(last(f.messages), /si esa sesión murió, se cierra sola/);
});
test("R10 + hueco c: la reserva vieja de un dueño muerto no bloquea para siempre: se cierra, su actividad abierta también y el retry sigue", async t => {
 const { f } = await setup(t, "acme/app", GHA_REVIEW); t.after(() => { ghaReviewHook = undefined; }); await f.command("adopt");
 const old = await reserveReview(f, AT, { segmentOwner: "sesion-muerta" }); assert.ok(enabled(await f.state()).segments.some(x => x.mode !== "closed"));
 await f.command("review"); const closed = await reviewOp(f, old); assert.equal(closed?.status === "confirmed" && closed.receipt.outcome, "failed"); assert.match(last(f.messages), /nunca se despachó/);
 assert.ok(enabled(await f.state()).segments.every(x => x.mode === "closed"), "la actividad del proceso muerto se cerró");
 const dispatches: string[][] = []; ghaReviewHook = ghaReviewPorts(f, { dispatches }); await f.command("review");
 assert.equal(enabled(await f.state()).operations.findLast(o => o.kind === "review")?.retryOf, old); assert.equal(dispatches.length, 1);
});
test("hueco c: una actividad de un proceso muerto cuya operación ya está cerrada no traba el comando siguiente: se cierra sola", async t => {
 const { f } = await setup(t); await f.command("adopt"); const id = await reserveReview(f, AT, { segmentOwner: "sesion-muerta" });
 const w = await f.state(); await updateWorkflow(f.checkout, 42, w.revision, saved => { const wf = saved as WorkflowV2; const l = enabled(wf);
  const lifecycle = confirmLifecycleOperation(l, { operationId: id, correlationId: "corr-colgada", subjectId: l.currentSubject, targetId: null, verifiedSubjectId: null, externalId: "review:x", outcome: "failed", at: AT });
  return { ...wf, lifecycle, revision: wf.revision + 1 }; });
 await f.command("resume"); assert.ok(enabled(await f.state()).segments.some(x => x.mode !== "closed"));
 await f.command("review"); const s = enabled(await f.state());
 assert.ok(s.segments.every(x => x.mode === "closed")); assert.equal(s.operations.findLast(o => o.kind === "review")?.status, "confirmed"); assert.equal(s.operations.findLast(o => o.kind === "review")?.retryOf, id);
});

// Hueco b: Land y Ready inciertos se cierran leyendo el PR; el merge SIEMPRE vuelve a pedir el sí de la persona.
async function readyToLand(t: TestContext) {
 const c = await setup(t); await c.f.command("adopt"); c.gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: c.head, body: "" }); await c.f.command("review");
 return { ...c, puts: () => effects(c.gh).filter(e => e.includes("PUT")).length, mergePrompts: () => c.f.prompts.filter(p => /Mergear el PR #42/.test(p)).length, op: async (kind: string) => enabled(await c.f.state()).operations.filter(o => o.kind === kind) };
}
test("hueco b · Land incierto y el PR ya está mergeado con el SHA pedido: se confirma por lectura, sin otro PUT, y sigue a Ship", async t => {
 const { f, gh, puts, op } = await readyToLand(t); gh.drop.merge = true; await f.command("land");
 assert.equal((await op("land"))[0]?.status, "unknown"); assert.equal(puts(), 1);
 gh.drop.merge = false; gh.pull.merged = true; gh.pull.mergeSha = "f".repeat(40); await f.command("land");
 const state = await f.state(), s = enabled(state), done = (await op("land"))[0];
 assert.equal(done?.status === "confirmed" && done.receipt.outcome, "succeeded"); assert.equal(puts(), 1, "reconciliar no mergea"); assert.equal(state.phase, "ship"); assert.ok(s.merges?.some(m => m.source === "operation" && m.operationId === done?.id));
});
test("hueco b · Land incierto con el PR abierto: se cierra como fallido y el retry vuelve a pedir el sí de la persona, sin reusar el anterior", async t => {
 const { f, gh, puts, mergePrompts, op } = await readyToLand(t); gh.drop.merge = true; await f.command("land");
 assert.equal(mergePrompts(), 1); gh.drop.merge = false; await f.command("land");
 const [first, second] = await op("land"); assert.equal(first?.status === "confirmed" && first.receipt.outcome, "failed"); assert.equal(second?.retryOf, first?.id); assert.equal(second?.status === "confirmed" && second.receipt.outcome, "succeeded");
 assert.equal(mergePrompts(), 2, "el merge pidió otra vez el sí"); assert.equal(puts(), 2); assert.equal(enabled(await f.state()).decisions.filter(d => d.kind === "land").length, 2);
});
test("hueco b · el merge de un retry siempre es de la persona, aunque Land diga auto; sin retry, la regla de siempre en cualquier repo", () => {
 assert.equal(landIsHuman(true, null), false); assert.equal(landIsHuman(true, "land:previo"), true);
 assert.equal(landIsHuman(false, null), true);
});
test("hueco b · Ready incierto con el PR todavía en draft: se cierra como fallido y vuelve a marcarse listo con su sí", async t => {
 const { f, gh, op } = await readyToLand(t); gh.drop.ready = true; await f.command("land");
 assert.equal((await op("ready"))[0]?.status, "unknown"); gh.drop.ready = false; await f.command("land");
 const [first, second] = await op("ready"); assert.equal(first?.status === "confirmed" && first.receipt.outcome, "failed"); assert.equal(second?.retryOf, first?.id); assert.equal(second?.status === "confirmed" && second.receipt.outcome, "succeeded"); assert.equal(gh.pull.merged, true);
});
test("hueco b · Ready incierto cuyo PR ya salió de draft: se confirma por lectura sin repetir `gh pr ready`", async t => {
 const { f, gh, op } = await readyToLand(t); gh.drop.ready = true; await f.command("land"); assert.equal((await op("ready"))[0]?.status, "unknown");
 const readies = () => effects(gh).filter(e => e.startsWith("pr ready")).length; const before = readies(); gh.drop.ready = false; gh.pull.draft = false; await f.command("land");
 const first = (await op("ready"))[0]; assert.equal(first?.status === "confirmed" && first.receipt.outcome, "succeeded"); assert.equal(readies(), before, "no repite el paso a listo");
});
test("R7/R8: Review GHA con un diff real que supera el tope: se dice el motivo antes de reservar, sin intento ni dispatch", async t => {
 const { f } = await setup(t, "acme/app", GHA_REVIEW, { files: { "grande.txt": "x".repeat(310_000) } }); t.after(() => { ghaReviewHook = undefined; });
 await f.command("adopt"); const dispatches: string[][] = []; ghaReviewHook = ghaReviewPorts(f, { dispatches }); await f.command("review");
 assert.match(last(f.messages), /No se despachó la Review GHA: .*supera el tope/); const s = enabled(await f.state());
 assert.equal(s.operations.length, 0); assert.equal(s.budget.attemptsUsed, 0); assert.equal(dispatches.length, 0);
});
