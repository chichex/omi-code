// C2: fronteras públicas del host, Git temporal real, GitHub/KB falsos y ninguna red.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import type { Workflow, WorkflowV2 } from "../src/harness/model.ts";
import { autoContinuity, continuityFixture, correctedAll } from "./helpers/lifecycle-continuity.ts";
import { continuityPauseLine } from "../src/harness/continuity-pause-text.ts";
import { persistGhaReviewRequest, resolveGhaReviewRequest } from "../src/harness/gha-review-io.ts";
import { GitHubReadClient } from "../src/harness/lifecycle-github-read.ts";
import type { LifecyclePorts } from "../src/tui/development-lifecycle.ts";
import { fakeRunner } from "./helpers/runner.ts";
import type { FakeGitHub } from "./helpers/lifecycle.ts";

function enabled(state: Workflow) {
 assert.ok(state.version === 2 && state.lifecycle.status === "enabled", "el host adoptó el PR recién publicado");
 return state.lifecycle;
}
const reviews = (state: Workflow) => enabled(state).operations.filter(o => o.kind === "review" && o.status === "confirmed");

for (const pushMode of ["ask", "auto"] as const) {
 test(`corrección verificada continúa al mismo PR, push Foundations ${pushMode} y Review del SHA nuevo`, async t => {
  const { f, gh, head } = await continuityFixture(t, { historical: true,
   foundations: { arranque: "auto", receta: "auto", push_pr: pushMode },
   change: block => { block.continuity = { ...autoContinuity, land: "manual" }; block.review.mode = "auto"; block.corrections.mode = "ask"; },
  });
  gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
  await f.command("adopt");
  let state = await f.state();
  assert.equal(state.phase, "implement", "la cadena autorizó una ronda por el permiso propio ask");
  const step = state.steps.at(-1)!;
  await f.action({ action: "step", id: step.id });
  await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 3);\n');
  await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: step.id });
  await f.write("value.cjs", "module.exports = 3;\n");
  await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: step.id });
  await f.invoke("omi_workflow_commit", { stepId: step.id, message: "fix: cubrir el valor 3", paths: ["value.cjs", "test.cjs"] });
  await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
  const newHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.checkout.root, encoding: "utf8" }).trim();
  gh.inline.length = 0;
  gh.reviews.push({ id: 602, login: "ada", state: "APPROVED", commit_id: newHead, body: "" });
  const beforePrompts = f.prompts.length;
  await f.action(correctedAll(await f.state()));
  state = await f.state();
  assert.equal(f.remote.pushed.get(f.checkout.branch), newHead, "verified continúa sin exigir otro comando fix");
  assert.equal(state.version === 2 && state.pullRequest?.number, 42);
  const s = enabled(state);
  assert.ok(s.operations.some(o => o.kind === "review" && o.subjectId === s.currentSubject && o.status === "confirmed"));
  assert.equal(s.budget.roundsUsed, 1);
  const pushPrompts = f.prompts.slice(beforePrompts).filter(p => /Push de la corrección/.test(p));
  assert.equal(pushPrompts.length, pushMode === "ask" ? 1 : 0, "corrections no decide la autoridad de push");
  assert.equal(gh.pull.merged, false, "Land manual espera comando");
 });
}


for (const mode of ["auto", "ask", "manual", "legacy"] as const) {
 test(`publicación fresca: entrada ${mode}, no confundir publicación con restore`, async t => {
  const { f, gh, number } = await continuityFixture(t, { change: block => {
   if (mode !== "legacy") block.continuity = { ...autoContinuity, entry: mode, review: "manual" };
  } });
  await f.command("pr");
  const state = await f.state();
  assert.equal(f.remote.prs.length, 1, "publicación real del fixture, no transición published fabricada");
  assert.equal(f.remote.prs[0]?.number, number);
  assert.equal(f.remote.pushed.get(f.checkout.branch), gh.pull.head());
  assert.equal(state.publication.status, "opened");
  if (mode === "auto" || mode === "ask") {
   assert.equal(state.phase, "review");
   assert.equal(enabled(state).operations.length, 0, "Review manual espera comando");
   assert.equal(state.version === 2 && state.pullRequest?.number, number);
   const adoptionPrompts = f.prompts.filter(p => /habilitar|continuidad|continuar.*lifecycle/i.test(p));
   if (mode === "auto") assert.equal(adoptionPrompts.length, 0, "entry:auto no pide confirmación de continuidad");
   else assert.ok(adoptionPrompts.length > 0, "entry:ask solicita confirmación");
  } else {
   assert.equal(state.phase, "done");
   assert.equal(state.version === 2 && state.lifecycle.status, "disabled");
  }
  assert.deepEqual(gh.mutations, [], "publicar/adoptar no hace ready ni merge");
 });
}

test("adopt explícito encadena Review → Land → Ship no aplicable sin otro comando", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, change: block => {
  block.continuity = { ...autoContinuity, entry: "manual" };
  block.review.mode = "auto"; block.land.mode = "auto";
 } });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("adopt");
 const state = await f.state(), s = enabled(state);
 assert.equal(reviews(state).length, 1, "adopt activa el avance configurado");
 assert.equal(gh.pull.merged, true, "Land reutiliza el ejecutor del host");
 assert.ok(s.completion, "Ship no aplicable se completa sólo después de observar el merge");
 assert.equal(s.completion.outcome, "not-applicable");
 assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 1);
});

test("continuidad auto conserva Review effect:ask y su rechazo detiene la cadena", async t => {
 const { f, gh } = await continuityFixture(t, { historical: true, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "ask";
 } });
 const confirm = f.context.ui.confirm.bind(f.context.ui);
 f.context.ui.confirm = async (title, detail, options) => {
  const previous = f.remote.confirmations;
  if (/Review del PR/.test(title)) f.remote.confirmations = false;
  try { return await confirm(title, detail, options); } finally { f.remote.confirmations = previous; }
 };
 await f.command("adopt");
 const state = await f.state();
 assert.ok(f.prompts.some(p => /Review del PR/.test(p)), "auto continuidad no concede autoridad del efecto");
 assert.equal(reviews(state).length, 0);
 assert.deepEqual(gh.mutations, []);
 const prompts = f.prompts.length;
 await f.emit("agent_before_settle", {});
 assert.equal(f.prompts.length, prompts, "rechazar no repregunta en el siguiente settle");
});

for (const cancellation of ["reject", "cancel"] as const) {
 test(`entry ask: ${cancellation} no adopta ni reintenta por settle/reload`, async t => {
  const { f, gh } = await continuityFixture(t, { change: block => { block.continuity = { ...autoContinuity, entry: "ask" }; } });
  const confirm = f.context.ui.confirm.bind(f.context.ui);
  f.context.ui.confirm = async (title, detail, options) => {
   if (/habilitar|continuidad|continuar.*lifecycle/i.test(title)) {
    const previous = f.remote.confirmations; f.remote.confirmations = false;
    try { await confirm(title, detail, options); } finally { f.remote.confirmations = previous; }
    if (cancellation === "cancel") throw new DOMException("La persona canceló la confirmación", "AbortError");
    return false;
   }
   return confirm(title, detail, options);
  };
  await f.command("pr");
  assert.ok(f.prompts.some(p => /habilitar|continuidad|continuar.*lifecycle/i.test(p)), "el caso alcanza el permiso de entrada");
  assert.equal((await f.state()).version === 2 && (await f.state()).phase, "done");
  const before = await f.state(), prompts = f.prompts.length, reads = gh.reads.length;
  await f.emit("agent_before_settle", {}); await f.attach(); await f.emit("session_start", { reason: "reload" });
  assert.equal((await f.state()).revision, before.revision);
  assert.equal(f.prompts.length, prompts); assert.equal(gh.reads.length, reads); assert.deepEqual(gh.mutations, []);
 });
}

test("histórico con auto: restore, reload y árbol no adoptan ni consultan GitHub", async t => {
 const { f, gh } = await continuityFixture(t, { historical: true, change: block => { block.continuity = { ...autoContinuity }; } });
 const before = await f.state(), calls = f.calls.length, prompts = f.prompts.length;
 await f.attach(); await f.emit("session_start", { reason: "reload" }); await f.emit("session_tree", {});
 assert.equal((await f.state()).revision, before.revision);
 assert.equal((await f.state()).version === 2 && (await f.state()).phase, "done");
 assert.equal(f.prompts.length, prompts); assert.deepEqual(gh.mutations, []); assert.equal(gh.reads.length, 0);
 assert.equal(f.calls.slice(calls).filter(c => c.command === "gh").length, 0);
});

for (const outcome of ["pass", "unknown", "high", "outside", "cancel", "error", "missing-group", "restore"] as const) {
 test(`evaluador host auto ${outcome}: sólo pass concede sin preguntar; si no, decide la persona (Dudas), nunca push/merge`, async t => {
  const { f, gh, head } = await continuityFixture(t, { historical: true, change: block => {
   block.continuity = { ...autoContinuity, land: "manual" }; block.review.mode = "auto"; block.corrections.mode = "auto";
  } });
  gh.inline.push({ id: 501, body: "Cubrir error del valor aprobado", commit_id: head, path: "value.cjs", line: 1 });
  let calls = 0;
  Reflect.set(f.context, "model", { provider: "mock", id: "mock", contextWindow: 200000 });
  Reflect.set(f.context.modelRegistry, "streamSimple", (_model: unknown, context: { tools: unknown[]; messages: { content: { text: string }[] }[] }, options: { toolChoice: string; cacheRetention: string }) => {
   calls++; assert.deepEqual(context.tools, []); assert.equal(options.toolChoice, "none"); assert.equal(options.cacheRetention, "none");
   const prompt = JSON.parse(context.messages[0]!.content[0]!.text) as { recipe: { objective: string }; material: string; findings: { id: string }[] };
   assert.equal(prompt.recipe.objective, "Devolver 2"); assert.match(prompt.material, /diff --git/);
   return { result: async () => {
    if (outcome === "cancel") throw new DOMException("Cancelado", "AbortError");
    if (outcome === "error") throw new Error("Modelo no disponible");
    if (outcome === "restore") await f.emit("session_tree", {});
    return { role: "assistant", provider: "mock", model: "mock", stopReason: "stop", usage: { input: 10, output: 10, totalTokens: 20, cacheRead: 0, cacheWrite: 0 },
     content: [{ type: "text", text: JSON.stringify({ verdict: outcome === "unknown" ? "unknown" : "pass", findings: outcome === "missing-group" ? [] : prompt.findings.map(finding => ({ id: finding.id, withinScope: outcome !== "outside", risk: outcome === "high" ? "high" : "low", humanRequired: false, reason: "Corregir manejo del valor dentro de la receta y del código observado" })) }) }] };
   } };
  });
  await f.command("adopt");
  const state = await f.state(), s = enabled(state);
  assert.equal(calls, 1, "usa el evaluador real conectado al modelo seleccionado, no texto remoto");
  // #115: sin evaluación segura es una duda y, con Dudas = preguntarte, se le pregunta a la persona (acá dice que sí).
  // Restaurar la sesión a mitad de la evaluación descarta todo: no hay a quién atribuir el sí.
  const opened = outcome !== "restore";
  assert.equal(state.phase === "implement", opened);
  assert.equal(s.budget.roundsUsed, opened ? 1 : 0);
  if (outcome === "pass") {
   const round = s.corrections?.at(-1); assert.equal(round?.scopeSource, "policy"); assert.match(round?.authorityHash ?? "", /^[a-f0-9]{64}$/);
   assert.equal(state.steps.at(-1)?.red, null); assert.equal(state.steps.at(-1)?.commit, null, "TDD y commit siguen pendientes");
   assert.equal(f.prompts.filter(p => /Corregir .*hallazgo/.test(p)).length, 0, "riesgo/alcance verificados no fuerzan otro sí");
  } else if (opened) {
   assert.equal(s.corrections?.at(-1)?.scopeSource, "person", "el evaluador no concede: lo valida la persona");
   assert.equal(f.prompts.filter(p => /Corregir .*hallazgo/.test(p)).length, 1);
  } else assert.equal(s.corrections?.length ?? 0, 0);
  assert.equal(f.remote.pushed.size, 0); assert.deepEqual(gh.mutations, []);
 });
}

for (const interruption of ["restore", "abort"] as const) {
 test(`Review does not reserve after ${interruption} during its own fresh pin await`, async t => {
  const { f, gh, kb } = await continuityFixture(t, { change: block => {
   block.continuity = autoContinuity; block.review.mode = "auto";
  } });
  const controller = new AbortController();
  Reflect.set(f.context, "signal", controller.signal);
  const currentPerillas = kb.currentPerillas.bind(kb);
  let reads = 0;
  kb.currentPerillas = async (...args) => {
   const document = await currentPerillas(...args);
   const state = await f.state();
   if (state.version === 2 && state.lifecycle.status === "enabled" && ++reads === 2) {
    if (interruption === "restore") await f.emit("session_tree", {});
    else controller.abort();
   }
   return document;
  };
  await f.command("pr");
  const state = await f.state();
  assert.ok(state.version === 2 && state.lifecycle.status === "enabled");
  assert.ok(reads >= 2, "interrupted the executor freshness await, not the outer host read");
  assert.equal(state.lifecycle.operations.length, 0, "must invalidate the continuation before reserving Review");
  assert.deepEqual(gh.mutations, []);
 });
}

// #115: lo que el evaluador de corrección no da por seguro es una duda. Antes pausaba la cadena como «error».
test("auto fix con un hallazgo ambiguo y Dudas = preguntarte: pregunta con el motivo; un no pausa sin «error» ni ronda", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.corrections.mode = "auto";
 } });
 gh.inline.push({ id: 501, body: "Tal vez hay que migrar infraestructura compartida; falta información", commit_id: head, path: "value.cjs", line: 1 });
 const confirm = f.context.ui.confirm.bind(f.context.ui);
 f.context.ui.confirm = async (title, detail, options) => {
  const previous = f.remote.confirmations;
  if (/Corregir/.test(title)) f.remote.confirmations = false;
  try { return await confirm(title, detail, options); } finally { f.remote.confirmations = previous; }
 };
 await f.command("adopt");
 const state = await f.state(), s = enabled(state);
 assert.equal(reviews(state).length, 1, "la cadena llegó a ingerir el hallazgo real de GitHub");
 assert.equal(s.ledger.length, 1); assert.equal(s.budget.roundsUsed, 0);
 assert.equal(s.corrections?.length ?? 0, 0, "sin el sí no hay ronda");
 assert.ok(f.confirmationDetails.some(d => /El evaluador aislado no la dio por segura/.test(d)), "la pregunta dice por qué duda");
 assert.equal(state.version === 2 && state.continuityPause?.reason, "declined", "un no de la persona, no un error");
 assert.notEqual(state.phase, "implement"); assert.deepEqual(gh.mutations, []);
 assert.equal(f.remote.pushed.size, 0);
});

// Después del PR la receta ya está aprobada: decidir_tras_receta decide igual que decidir solo.
for (const dudas of ["decidir", "decidir_tras_receta"] as const) test(`auto fix con un hallazgo ambiguo y Dudas = ${dudas}: corrige sin preguntar y lo anota en el PR`, async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, rules: { dudas, rendirse: "frenar", incierta: "frenar" }, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.corrections.mode = "auto";
 } });
 gh.inline.push({ id: 501, body: "Tal vez hay que migrar infraestructura compartida; falta información", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("adopt");
 const state = await f.state(), s = enabled(state);
 assert.ok(!f.prompts.some(p => /Corregir 1 hallazgo/.test(p)), "decidir solo no pregunta");
 const round = s.corrections?.at(-1);
 assert.equal(round?.scopeSource, "decided"); assert.match(round?.authorityHash ?? "", /^[a-f0-9]{64}$/);
 assert.equal(state.phase, "implement", "la ronda quedó abierta para el agente");
 assert.equal(state.version === 2 && state.autonomy?.at(-1)?.brake, "correction-scope");
 assert.equal(gh.notes.length, 1, "la decisión quedó anotada en el PR"); assert.match(gh.notes[0]!, /OMI decidió sola/);
 assert.equal(f.remote.pushed.size, 0, "decidir la ronda no concede el push");
});

test("omi-code: Review GHA auto despacha sin pedir permiso, como cualquier repo (#115)", async t => {
 const { f, gh } = await continuityFixture(t, { repo: "chichex/omi-code", historical: true, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "auto";
  block.review.provider = { kind: "gha", workflow: "review.yml", ref: "main", contract: "omi-review-v1" };
 } });
 const confirm = f.context.ui.confirm.bind(f.context.ui);
 f.context.ui.confirm = async (title, detail, options) => {
  const previous = f.remote.confirmations;
  if (/Review del PR/.test(title)) f.remote.confirmations = false;
  try { return await confirm(title, detail, options); } finally { f.remote.confirmations = previous; }
 };
 await f.command("adopt");
 assert.ok(!f.prompts.some(p => /Review del PR/.test(p)), "review.mode auto no pide el sí del dispatch, tampoco en omi-code");
 // El GitHub falso no corre el workflow: lo que importa es que la reserva la autorizó la política, no una persona.
 const s = enabled(await f.state()), op = s.operations.find(o => o.kind === "review");
 assert.equal(s.decisions.find(d => d.id === op?.decisionId)?.source, "policy", "el dispatch lo autorizó review.mode auto");
});

test("Review manual espera comando; el comando explícito luego encadena Land y Ship", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, change: block => {
  block.continuity = { ...autoContinuity, review: "manual" }; block.review.mode = "auto"; block.land.mode = "auto";
 } });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("adopt");
 assert.equal(reviews(await f.state()).length, 0); assert.deepEqual(gh.mutations, []);
 await f.command("review");
 assert.equal(reviews(await f.state()).length, 1);
 assert.equal(gh.pull.merged, true);
 assert.equal(enabled(await f.state()).completion?.outcome, "not-applicable");
});

test("omi-code: con Land automático mergea sin preguntar (#115)", async t => {
 const { f, gh, head } = await continuityFixture(t, { repo: "chichex/omi-code", historical: true, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.land.mode = "auto";
 } });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 const confirm = f.context.ui.confirm.bind(f.context.ui);
 f.context.ui.confirm = async (title, detail, options) => {
  const previous = f.remote.confirmations;
  if (/Mergear el PR/.test(title)) f.remote.confirmations = false;
  try { return await confirm(title, detail, options); } finally { f.remote.confirmations = previous; }
 };
 await f.command("adopt");
 assert.equal(reviews(await f.state()).length, 1);
 assert.ok(!f.prompts.some(p => /Mergear el PR/.test(p)), "Land auto no pregunta antes de mergear, tampoco en omi-code");
 assert.equal(gh.pull.merged, true); assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 1);
 assert.equal(enabled(await f.state()).completion?.outcome, "not-applicable");
});

test("riesgo alto con Land en riesgo bajo: marca listo, no mergea y pausa sin «efecto incierto»", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, risk: "high", change: block => {
  block.continuity = { ...autoContinuity, entry: "manual" };
  block.review.mode = "auto"; block.land.mode = "auto";
 } });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("adopt");
 const state = await f.state();
 assert.equal(reviews(state).length, 1);
 assert.equal(gh.pull.draft, false, "el paso a listo no depende del riesgo: sale de draft");
 assert.equal(gh.pull.merged, false); assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 0);
 const pause = state.version === 2 ? state.continuityPause : undefined;
 assert.deepEqual(pause && { reason: pause.reason, stage: pause.stage }, { reason: "land-risk-exceeded", stage: "land" }, "es una precondición sin efecto, no un error");
 const line = continuityPauseLine(pause!);
 assert.doesNotMatch(line, /efecto incierto/);
 assert.match(line, /no se mergeó nada/);
 assert.match(line, /mergealo vos en GitHub y corré \/omi-work land/);
 assert.match(pause?.detail ?? "", /riesgo alto.*land\.maxRisk/, "el detalle dice qué perilla lo frena");
 // La salida que da el texto: el merge hecho afuera se registra aunque el riesgo supere al aceptado.
 gh.pull.merged = true; gh.pull.mergeSha = "e".repeat(40);
 await f.command("land");
 const after = await f.state();
 assert.ok(after.version === 2 && after.lifecycle.status === "enabled");
 assert.equal(after.lifecycle.merges?.length, 1, "registra el merge externo y pasa a Ship");
 assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 0, "OMI no mergeó");
});

for (const risk of ["low", "high"] as const) test(`checks en rojo con riesgo ${risk}: pausa «Land no listo» enseguida, nunca invita a mergear afuera`, async t => {
 const wait = landClock(() => {});
 const { f, gh, head } = await continuityFixture(t, { historical: true, risk, lifecycle: wait.ports, change: block => {
  block.continuity = { ...autoContinuity, entry: "manual" };
  block.review.mode = "auto"; block.land.mode = "auto";
 } });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 gh.checks[0]!.conclusion = "failure"; gh.mergeableState = "blocked";
 await f.command("adopt");
 const state = await f.state();
 assert.equal(gh.pull.merged, false); assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 0);
 assert.equal(wait.polls(), 0, "un check en rojo no se espera: esperar no lo arregla");
 const pause = state.version === 2 ? state.continuityPause : undefined;
 assert.deepEqual(pause && { reason: pause.reason, stage: pause.stage }, { reason: "land-not-ready", stage: "land" }, "la causa son los checks, no el riesgo");
 assert.equal(pause?.detail, "Land no está listo: Falló el check `cierre`");
 assert.doesNotMatch(continuityPauseLine(pause!), /GitHub/, "no sugiere mergear afuera");
 assert.match(continuityPauseLine(pause!), /alcanza con volver a correr \/omi-work land/);
});

// Land espera el CI (#119, #122): tras el push corren a la vez la Review (~3,5 min) y `cierre` (~10,5 min). Land llegaba
// antes, leía GitHub una vez y pausaba. Ahora sondea con plazo, fuera de operate(): mirar GitHub no gasta presupuesto.
/** Reloj falso de la espera de Land y del tiempo activo: cada sondeo avanza el reloj y deja que el test cambie GitHub. */
function landClock(onPoll: (poll: number) => void, limitMs = 30 * 60_000) {
 let clock = 0, polls = 0;
 const ports: LifecyclePorts = { monotonic: () => clock, landWait: { pollMs: 20_000, limitMs, now: () => clock, sleep: async (ms, signal) => { signal.throwIfAborted(); clock += ms; polls++; onPoll(polls); } } };
 return { ports, polls: () => polls };
}
async function landWaitFixture(t: Parameters<typeof continuityFixture>[0], onPoll: (gh: FakeGitHub, poll: number) => void, limitMs?: number) {
 let gh: FakeGitHub | undefined;
 const wait = landClock(poll => { if (gh) onPoll(gh, poll); }, limitMs);
 const fixture = await continuityFixture(t, { historical: true, lifecycle: wait.ports, change: block => {
  block.continuity = { ...autoContinuity, entry: "manual" }; block.review.mode = "auto"; block.land.mode = "auto";
 } });
 gh = fixture.gh; fixture.gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: fixture.head, body: "" });
 return { ...fixture, polls: wait.polls };
}
const pauseOf = (state: Workflow) => state.version === 2 ? state.continuityPause : undefined;
const shown = (f: { progress: unknown[] }) => JSON.stringify(f.progress);

test("Land espera el CI: con `cierre` en curso sondea y, al pasar a verde, mergea sin pausar ni gastar presupuesto", async t => {
 const { f, gh, polls } = await landWaitFixture(t, (gh, poll) => { if (poll === 2) { gh.checks[0]!.status = "completed"; gh.checks[0]!.conclusion = "success"; gh.mergeableState = "clean"; } });
 gh.checks[0]!.status = "in_progress"; gh.checks[0]!.conclusion = null; gh.mergeableState = "blocked";
 await f.command("adopt");
 const state = await f.state(), s = enabled(state);
 assert.equal(gh.pull.merged, true, "mergea cuando GitHub termina"); assert.equal(polls(), 2);
 assert.equal(pauseOf(state), undefined, "no pausa");
 assert.ok(s.budget.activeMilliseconds < 20_000, `la espera no se cobra al presupuesto: ${s.budget.activeMilliseconds} ms activos`);
 assert.match(shown(f), /Land espera a GitHub: `cierre` en curso \(0 min de 30\)/, "el avance se ve en la TUI");
 assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 1);
});

test("Land espera el CI: mientras GitHub calcula la mergeability (null) espera y después sigue", async t => {
 const { f, gh, polls } = await landWaitFixture(t, (gh, poll) => { if (poll === 1) { gh.mergeable = true; gh.mergeableState = "clean"; } });
 gh.mergeable = null; gh.mergeableState = "unknown";
 await f.command("adopt");
 assert.equal(gh.pull.merged, true); assert.equal(polls(), 1); assert.equal(pauseOf(await f.state()), undefined);
 assert.match(shown(f), /Land espera a GitHub: calcula si se puede mergear/);
});

test("Land espera el CI: un check requerido que todavía no aparece se espera", async t => {
 const { f, gh, polls } = await landWaitFixture(t, (gh, poll) => {
  if (poll === 1) gh.checks.push({ id: 1001, name: "cierre", app: 15368, conclusion: null, status: "queued" });
  if (poll === 3) { gh.checks[0]!.status = "completed"; gh.checks[0]!.conclusion = "success"; }
 });
 gh.checks.length = 0;
 await f.command("adopt");
 assert.equal(gh.pull.merged, true); assert.equal(polls(), 3); assert.equal(pauseOf(await f.state()), undefined);
 assert.match(shown(f), /Land espera a GitHub: `cierre` sin empezar/);
});

test("Land espera el CI: con conflictos pausa enseguida, sin esperar", async t => {
 const { f, gh, polls } = await landWaitFixture(t, () => {});
 gh.mergeable = false; gh.mergeableState = "dirty";
 await f.command("adopt");
 const pause = pauseOf(await f.state());
 assert.equal(gh.pull.merged, false); assert.equal(polls(), 0);
 assert.deepEqual(pause && { reason: pause.reason, detail: pause.detail }, { reason: "land-not-ready", detail: "Land no está listo: El PR tiene conflictos con main" });
});

test("Land espera el CI: al vencer el plazo pausa «Land no listo» con lo que faltó; volver a correr land alcanza", async t => {
 const { f, gh, polls } = await landWaitFixture(t, () => {});
 gh.checks[0]!.status = "in_progress"; gh.checks[0]!.conclusion = null; gh.mergeableState = "blocked";
 await f.command("adopt");
 const pause = pauseOf(await f.state());
 assert.equal(gh.pull.merged, false); assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 0);
 assert.equal(polls(), 90, "30 min de a 20 s");
 assert.deepEqual(pause && { reason: pause.reason, stage: pause.stage, detail: pause.detail }, { reason: "land-not-ready", stage: "land", detail: "Land no está listo: GitHub todavía no terminó `cierre` tras esperar 30 min" });
 assert.match(continuityPauseLine(pause!), /alcanza con volver a correr \/omi-work land/);
 assert.match(shown(f), /\(29 min de 30\)/);
 // Lo que dice el texto: con `cierre` en verde, /omi-work land sigue solo hasta el merge.
 gh.checks[0]!.status = "completed"; gh.checks[0]!.conclusion = "success"; gh.mergeableState = "clean";
 await f.command("land");
 assert.equal(gh.pull.merged, true);
});

test("Land espera el CI: si lo mergean afuera durante la espera, pausa enseguida y land lo registra", async t => {
 const { f, gh, polls } = await landWaitFixture(t, (gh, poll) => { if (poll === 1) { gh.pull.merged = true; gh.pull.mergeSha = "e".repeat(40); } });
 gh.checks[0]!.status = "in_progress"; gh.checks[0]!.conclusion = null;
 await f.command("adopt");
 const pause = pauseOf(await f.state());
 assert.equal(polls(), 1, "no sigue esperando un PR que ya no está abierto");
 assert.deepEqual(pause && { reason: pause.reason, detail: pause.detail }, { reason: "land-not-ready", detail: "Land no está listo: El PR ya se mergeó" });
 await f.command("land");
 const after = await f.state();
 assert.ok(after.version === 2 && after.lifecycle.status === "enabled"); assert.equal(after.lifecycle.merges?.length, 1, "registra el merge externo");
 assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 0, "OMI no mergeó");
});

test("Land espera el CI: cancelar corta la espera sin otra lectura ni merge", async t => {
 const controller = new AbortController();
 const { f, gh, polls } = await landWaitFixture(t, (_gh, poll) => { if (poll === 1) controller.abort(); });
 gh.checks[0]!.status = "in_progress"; gh.checks[0]!.conclusion = null;
 Reflect.set(f.context, "signal", controller.signal);
 let readsAtAbort = -1;
 const handle = gh.handle; gh.handle = (args, input) => { if (controller.signal.aborted && readsAtAbort < 0) readsAtAbort = gh.reads.length; return handle(args, input); };
 await f.command("adopt");
 assert.equal(polls(), 1, "no vuelve a dormir"); assert.equal(gh.pull.merged, false);
 assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 0);
 assert.equal(readsAtAbort, -1, "después de cancelar no se lee más GitHub");
});

test("Al rendirse = seguir: sin rondas, los hallazgos quedan anotados y Land mergea igual (#115)", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, rules: { dudas: "preguntar", rendirse: "seguir", incierta: "frenar" }, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.land.mode = "auto"; block.corrections.maxRounds = 0;
 } });
 gh.inline.push({ id: 501, body: "Renombrar la variable para que se lea mejor", commit_id: head, path: "value.cjs", line: 1 });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("adopt");
 const state = await f.state(), s = enabled(state);
 assert.equal(s.ledger[0]?.dispositions.at(-1)?.status, "deferred", "el hallazgo queda para después, no se pierde");
 assert.equal(gh.pull.merged, true, "pasa a Land y mergea con su permiso");
 assert.equal(state.version === 2 && state.autonomy?.[0]?.brake, "rounds-exhausted");
 // El comentario dice qué pasó, la regla y el próximo paso, y lista el hallazgo con su nombre corto (#124).
 const note = gh.notes.find(n => n.startsWith("<!-- omi-development:autonomy id=autonomy:1 -->\n**OMI decidió sola** · Intentos agotados\n"));
 assert.ok(note, "lo anota en el PR");
 assert.match(note, /^- \*\*Regla aplicada:\*\* «Al rendirse: seguir», de Foundations$/m);
 assert.match(note, /^- \*\*Queda 1 hallazgo anotado en el PR, para después del merge:\*\*\n {2}- comentario 501 · sin severidad · Renombrar la variable para que se lea mejor$/m);
 assert.doesNotMatch(note, /review:/, "sin review:<uuid>:");
});

test("Al rendirse = frenar: sin rondas pausa como siempre y no mergea", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, rules: { dudas: "preguntar", rendirse: "frenar", incierta: "frenar" }, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.land.mode = "auto"; block.corrections.maxRounds = 0;
 } });
 gh.inline.push({ id: 501, body: "Renombrar la variable para que se lea mejor", commit_id: head, path: "value.cjs", line: 1 });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("adopt");
 const state = await f.state();
 assert.equal(state.version === 2 && state.continuityPause?.reason, "rounds-exhausted");
 assert.equal(gh.pull.merged, false); assert.deepEqual(gh.notes, []);
});

// Review GHA cuyo material no entra: el recibo la cierra como fallida (no incierta), con su motivo.
function tooBigGhaReview(checkout: Parameters<typeof persistGhaReviewRequest>[0]): NonNullable<LifecyclePorts["ghaReview"]> {
 return (state: WorkflowV2, id: string) => {
  const s = enabled(state), op = s.operations.find(o => o.id === id)!, subject = s.subjects.find(x => x.id === op.subjectId)!, workflowSha = "e".repeat(40);
  const request = { repo: s.root.repo, pr: subject.number, headSha: subject.headSha, baseSha: subject.baseSha, correlationId: op.correlationId, createdAfter: new Date(Date.parse(op.history[0]!.at) - 300000).toISOString(), workflow: { id: 7, path: ".github/workflows/claude-review.yml", ref: "main", sha: workflowSha } };
  const run = { id: 1001, workflow_id: 7, path: request.workflow.path, head_sha: workflowSha, head_branch: "main", event: "workflow_dispatch", display_title: `omi-review-v1 PR #${subject.number} ${op.correlationId}`, run_attempt: 1, status: "completed", conclusion: "success", created_at: new Date().toISOString(), repository: { full_name: s.root.repo } };
  let clock = 0;
  return { request, ports: { runner: fakeRunner(), timeoutSeconds: 60, now: () => clock, wait: async () => { clock += 10000; }, signal: AbortSignal.timeout(10000), beforeDispatch: async () => {},
   recordRequest: input => persistGhaReviewRequest(checkout, 42, id, input), listRuns: async () => [run],
   loadArtifact: async () => JSON.stringify({ version: 1, contract: "omi-review-v1", repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: request.baseSha, diffBaseSha: request.baseSha, workflowSha, materialHash: "f".repeat(64), correlationId: request.correlationId, runId: 1001, runAttempt: 1, fileCount: 24, materialComplete: false, state: "incomplete", verdict: "unknown", findings: [] }),
   currentSubject: async () => ({ repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: request.baseSha }) } };
 };
}
// Review #118: el catch que reintenta sólo traga el fallo de una operación que cerró ESTE intento. Un no al reintento no lo es.
test("Intentos repite una Review que falló; un no al reintento pausa como un no y no queda como decisión de OMI", async t => {
 let ports: LifecyclePorts["ghaReview"];
 const { f } = await continuityFixture(t, { historical: true, attempts: 2, lifecycle: { ghaReview: (state, id) => ports?.(state, id) }, change: block => {
  block.continuity = { ...autoContinuity, land: "manual" };
  block.review = { mode: "ask", provider: { kind: "gha", workflow: "claude-review.yml", ref: "main", contract: "omi-review-v1" }, timeoutSeconds: 60 };
 } });
 ports = tooBigGhaReview(f.checkout);
 const confirm = f.context.ui.confirm.bind(f.context.ui); let asked = 0;
 f.context.ui.confirm = async (title, detail, options) => /^Review del PR/.test(title) && ++asked > 1 ? false : confirm(title, detail, options);
 await f.command("adopt");
 const state = await f.state(), s = enabled(state);
 assert.equal(asked, 2, "Intentos repitió la Review fallida y pidió su sí");
 assert.deepEqual(s.operations.filter(o => o.kind === "review").map(o => o.status === "confirmed" && o.receipt.outcome), ["failed"], "el no no reservó otra Review");
 assert.equal(state.version === 2 && state.continuityPause?.reason, "declined", "pausa como un no, no como sin progreso");
 assert.deepEqual(state.version === 2 && state.autonomy?.map(e => e.brake), ["operation-failed"], "sólo el fallo real se anota como decisión de OMI");
 assert.match(state.version === 2 ? state.autonomy?.[0]?.detail ?? "" : "", /quedó cerrada como fallida/);
});

// Review #118: lo decidido antes del PR ya va en su cuerpo. Al publicarse queda anotado: no se repite como comentario.
test("una decisión previa al PR va en su cuerpo y no se repite en comentarios; sólo la posterior al PR comenta", async t => {
 const { f, gh, head } = await continuityFixture(t, { rules: { dudas: "decidir", rendirse: "seguir", incierta: "frenar" }, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.land.mode = "auto"; block.corrections.maxRounds = 0;
 } });
 await f.action({ action: "pause", reason: "No sé si tocar la configuración compartida" });
 gh.inline.push({ id: 501, body: "Renombrar la variable para que se lea mejor", commit_id: head, path: "value.cjs", line: 1 });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("pr");
 const state = await f.state();
 assert.match(f.remote.prBody, /## Decisiones que tomó OMI[\s\S]*El agente quería pausar/, "la decisión previa va en el cuerpo del PR");
 assert.deepEqual(state.version === 2 && state.autonomy?.map(e => [e.brake, e.noted]), [["pause", true], ["rounds-exhausted", true]]);
 assert.equal(gh.notes.length, 1, "un solo comentario: el de la decisión posterior al PR"); assert.match(gh.notes[0]!, /Intentos agotados/);
 assert.equal(gh.pull.merged, true);
});

// Main avanza: otro PR entra a main después de adoptar. GitHub no mueve `pull.base.sha` por eso; sí la fija en la punta de
// main con cada push al PR. Antes, Land exigía que la punta de main fuera la base guardada y no mergeaba nunca más
// («Lectura Land incompleta»), y tras un push la Review del HEAD nuevo pausaba con error. Ej.: adoptado sobre X, main en A.
const MAIN = "a".repeat(40);
const puts = (gh: FakeGitHub) => gh.mutations.filter(args => args.includes("PUT"));
test("main avanza antes de Land, con el CI en verde y sin strict: Land compara con la punta real y mergea", async t => {
 const { f, gh, head, polls } = await landWaitFixture(t, () => {});
 gh.main = MAIN;
 await f.command("adopt");
 assert.equal(pauseOf(await f.state()), undefined, "no pausa");
 assert.equal(gh.pull.merged, true); assert.equal(polls(), 0);
 assert.deepEqual(puts(gh).map(args => args.find(a => a.startsWith("sha="))), [`sha=${head}`], "un solo PUT, con el SHA exacto");
 assert.ok(gh.reads.some(r => r.endsWith(`/compare/${MAIN}...${head}`)), "el PR se compara con la punta real de main");
});

test("main avanza durante la espera de Land: mergea cuando el CI termina, sin pausar", async t => {
 const { f, gh, polls } = await landWaitFixture(t, (gh, poll) => {
  if (poll === 1) gh.main = MAIN;
  if (poll === 2) { gh.checks[0]!.status = "completed"; gh.checks[0]!.conclusion = "success"; gh.mergeableState = "clean"; }
 });
 gh.checks[0]!.status = "in_progress"; gh.checks[0]!.conclusion = null; gh.mergeableState = "blocked";
 await f.command("adopt");
 assert.equal(pauseOf(await f.state()), undefined, "no pausa");
 assert.equal(gh.pull.merged, true); assert.equal(polls(), 2); assert.equal(puts(gh).length, 1);
});

// Con strict, GitHub exige que el PR incluya la punta de main: Land no mergea y lo dice, lo informe GitHub (behind) o
// todavía no (clean viejo, pero la comparación con la punta dice que está atrás).
for (const state of ["behind", "clean"] as const) test(`strict y el PR atrás de main (GitHub informa ${state}): no mergea y pausa «Land no listo» con «atrás de main»`, async t => {
 const { f, gh, polls } = await landWaitFixture(t, () => {});
 gh.strict = true; gh.main = MAIN; gh.mergeableState = state;
 await f.command("adopt");
 const pause = pauseOf(await f.state());
 assert.equal(gh.pull.merged, false); assert.equal(puts(gh).length, 0); assert.equal(polls(), 0, "esperar no lo arregla");
 assert.deepEqual(pause && { reason: pause.reason, stage: pause.stage, detail: pause.detail }, { reason: "land-not-ready", stage: "land", detail: "Land no está listo: El PR está atrás de main: actualizá la rama con main" });
});

// La base del PR cambió sin un push de OMI: volver a correr land no lo arregla. La pausa dice la salida que sí existe
// (mergear en GitHub y registrarlo con /omi-work land, o /omi-work stop) y no promete que alcanza con volver a correr.
const EXIT = "Para mergearlo, mergeá en GitHub y corré /omi-work land, que registra el merge externo; si no, /omi-work stop.";
const changedText = (what: string) => `El PR #42 cambió en GitHub fuera de OMI (${what}). ${EXIT}`;
const short = (sha: string) => sha.slice(0, 12);
function assertChangedPause(pause: ReturnType<typeof pauseOf>, detail: string, stage = "land"): void {
 assert.deepEqual(pause && { reason: pause.reason, stage: pause.stage, detail: pause.detail }, { reason: "land-risk-exceeded", stage, detail });
 const line = continuityPauseLine(pause!);
 assert.doesNotMatch(line, /alcanza con volver a correr|efecto incierto/); assert.match(line, /mergealo vos en GitHub y corré \/omi-work land para registrarlo/);
}
test("la base del PR cambia sin un push de OMI durante la espera: no mergea, corta en esa lectura y pausa con la salida real", async t => {
 let base = "";
 const { f, gh, polls } = await landWaitFixture(t, (gh, poll) => {
  if (poll === 1) { base = gh.pull.base; gh.main = MAIN; gh.pull.base = MAIN; gh.checks[0]!.status = "completed"; gh.checks[0]!.conclusion = "success"; gh.mergeableState = "clean"; }
 });
 gh.checks[0]!.status = "in_progress"; gh.checks[0]!.conclusion = null; gh.mergeableState = "blocked";
 await f.command("adopt");
 assert.equal(gh.pull.merged, false); assert.equal(puts(gh).length, 0); assert.equal(polls(), 1, "esperar no lo arregla: no tolera más lecturas");
 assertChangedPause(pauseOf(await f.state()), changedText(`base ${short(MAIN)}, OMI espera ${short(base)}`));
});
test("la base del PR ya cambió al correr /omi-work land: no abre el paso a listo ni el merge y dice la salida real", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, change: block => { block.continuity = { ...autoContinuity, entry: "manual", land: "manual" }; block.review.mode = "auto"; block.land.mode = "auto"; } });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("adopt");
 const base = gh.pull.base; gh.main = MAIN; gh.pull.base = MAIN;
 const operations = enabled(await f.state()).operations.length, mutations = gh.mutations.length, before = f.messages.length;
 await f.command("land");
 assert.ok(f.messages.slice(before).includes(changedText(`base ${short(MAIN)}, OMI espera ${short(base)}`)), f.messages.slice(before).join("\n"));
 assert.equal(enabled(await f.state()).operations.length, operations, "ni ready ni land: la lectura ya sabe que no coincide");
 assert.equal(gh.mutations.length, mutations); assert.equal(gh.pull.merged, false); assert.equal(gh.pull.draft, true);
});

// El recibo del push con la base vieja (revisión de #132): el push se confirma por el HEAD; si GitHub todavía informa la base
// anterior y la pone al día después, el recibo quedaba sin `:base:` y Review y Land del HEAD nuevo fallaban siempre.
async function pushedWithMainMoved(t: Parameters<typeof continuityFixture>[0], baseLag: number, review: "auto" | "manual") {
 const fixture = await continuityFixture(t, { historical: true, foundations: { arranque: "auto", receta: "auto", push_pr: "auto" }, lifecycle: { pushReadDelays: [1, 1, 1, 1] },
  change: block => { block.continuity = { ...autoContinuity, review, land: "manual" }; block.review.mode = "auto"; block.corrections.mode = "ask"; block.land.mode = "auto"; } });
 const { f, gh, head } = fixture;
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("adopt");
 const adopted = gh.pull.base; gh.main = MAIN; gh.baseLag = baseLag;
 const newHead = await correctValue(f);
 gh.inline.length = 0; gh.reviews.push({ id: 602, login: "ada", state: "APPROVED", commit_id: newHead, body: "" });
 await f.action(correctedAll(await f.state()));
 const push = enabled(await f.state()).operations.find(o => o.kind === "push");
 return { ...fixture, adopted, newHead, receipt: push?.status === "confirmed" ? push.receipt.externalId : undefined };
}
test("GitHub informa la base nueva un rato después del push: OMI relee con las esperas del push y el recibo la guarda", async t => {
 // Dos lecturas del HEAD nuevo con la base vieja: la que confirma el push y la del recibo; la primera relectura ya la ve.
 const { f, gh, newHead, receipt } = await pushedWithMainMoved(t, 2, "auto");
 assert.equal(receipt, `pull:42:${newHead}:base:${MAIN}`);
 await f.command("land");
 assert.equal(gh.pull.merged, true); assert.deepEqual(puts(gh).map(args => args.find(a => a.startsWith("sha="))), [`sha=${newHead}`]);
});
test("GitHub informa la base nueva recién después de confirmar el push: Review y Land no abren operaciones, dicen la salida real y el merge externo se registra", async t => {
 // Seis lecturas con la base vieja: la que confirma el push, la del recibo y las cuatro relecturas. La séptima ya la trae.
 const { f, gh, adopted, newHead, receipt } = await pushedWithMainMoved(t, 6, "auto");
 assert.equal(receipt, `pull:42:${newHead}`, "agotadas las relecturas, el recibo queda sin base nueva");
 const text = changedText(`base ${short(MAIN)}, OMI espera ${short(adopted)}`);
 const s = enabled(await f.state()), subject = s.subjects.find(x => x.id === s.currentSubject);
 assert.ok(!s.operations.some(o => o.kind === "review" && o.subjectId === subject?.id), "la Review del HEAD nuevo no se reservó");
 assertChangedPause(pauseOf(await f.state()), text, "review");
 for (const command of ["review", "land"]) {
  const before = f.messages.length;
  await f.command(command);
  assert.ok(f.messages.slice(before).includes(text), `${command}: ${f.messages.slice(before).join("\n")}`);
 }
 const after = enabled(await f.state());
 assert.deepEqual(after.operations.map(o => o.kind), s.operations.map(o => o.kind), "ni Review ni ready ni land: sin operaciones que se cierran como fallidas");
 // La salida que da el texto: la persona mergea en GitHub y /omi-work land lo registra.
 gh.pull.merged = true; gh.pull.mergeSha = "e".repeat(40);
 await f.command("land");
 assert.equal(enabled(await f.state()).merges?.length, 1, "registra el merge externo");
 assert.equal(puts(gh).length, 0, "OMI no mergeó");
});

// Land sólo leyó: una lectura que falla no deja ningún efecto incierto. Pausa «Land no listo» con la causa, no «error».
for (const when of ["durante la espera", "en la primera lectura"] as const) test(`una lectura de Land que falla ${when}: pausa «Land no listo» con la causa y volver a correr land alcanza`, async t => {
 let failing = when === "en la primera lectura";
 const { f, gh, polls } = await landWaitFixture(t, (gh, poll) => { if (poll === 1) { failing = true; gh.checks[0]!.status = "completed"; gh.checks[0]!.conclusion = "success"; gh.mergeableState = "clean"; } });
 if (when === "durante la espera") { gh.checks[0]!.status = "in_progress"; gh.checks[0]!.conclusion = null; gh.mergeableState = "blocked"; }
 const handle = gh.handle;
 gh.handle = (args, input) => failing && args.some(a => a.includes("/compare/")) ? { code: 1, stdout: "HTTP/2.0 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{\"message\":\"API rate limit exceeded\"}" } : handle(args, input);
 await f.command("adopt");
 const pause = pauseOf(await f.state());
 assert.equal(gh.pull.merged, false); assert.equal(polls(), when === "durante la espera" ? 3 : 0);
 assert.deepEqual(pause && { reason: pause.reason, stage: pause.stage }, { reason: "land-not-ready", stage: "land" });
 assert.equal(pause?.detail, "Land no está listo: Lectura Land incompleta: GitHub respondió HTTP 403; no se suponen permisos, aprobaciones ni protecciones que no se leyeron");
 const line = continuityPauseLine(pause!);
 assert.doesNotMatch(line, /efecto incierto/); assert.match(line, /alcanza con volver a correr \/omi-work land/);
 failing = false;
 await f.command("land");
 assert.equal(gh.pull.merged, true, "con GitHub de vuelta, /omi-work land mergea");
});

/** La ronda del hallazgo 501: rojo, verde, commit y todos los D. Devuelve el HEAD nuevo. */
async function correctValue(f: Awaited<ReturnType<typeof continuityFixture>>["f"]): Promise<string> {
 const step = (await f.state()).steps.at(-1)!;
 await f.action({ action: "step", id: step.id });
 await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 3);\n');
 await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: step.id });
 await f.write("value.cjs", "module.exports = 3;\n");
 await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: step.id });
 await f.invoke("omi_workflow_commit", { stepId: step.id, message: "fix: cubrir el valor 3", paths: ["value.cjs", "test.cjs"] });
 await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
 return execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.checkout.root, encoding: "utf8" }).trim();
}
const pushedSubject = (state: Workflow, head: string) => enabled(state).subjects.find(x => x.headSha === head && !x.mergedSha);
test("main avanza y después hay un push de corrección: la base que GitHub informa queda en el recibo, la Review del HEAD nuevo corre y Land mergea", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, foundations: { arranque: "auto", receta: "auto", push_pr: "auto" },
  change: block => { block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.corrections.mode = "ask"; block.land.mode = "auto"; } });
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("adopt");
 const adopted = gh.pull.base;
 gh.main = MAIN;
 const newHead = await correctValue(f);
 gh.inline.length = 0; gh.reviews.push({ id: 602, login: "ada", state: "APPROVED", commit_id: newHead, body: "" });
 await f.action(correctedAll(await f.state()));
 const state = await f.state(), s = enabled(state), subject = pushedSubject(state, newHead);
 assert.equal(f.remote.pushed.get(f.checkout.branch), newHead); assert.equal(gh.pull.base, MAIN, "el push fijó la base del PR en la punta de main");
 assert.equal(subject?.baseSha, adopted, "el sujeto no se reescribe");
 const push = s.operations.find(o => o.kind === "push");
 assert.equal(push?.status === "confirmed" && push.receipt.externalId, `pull:42:${newHead}:base:${MAIN}`, "el recibo del push guarda la base observada");
 assert.ok(s.operations.some(o => o.kind === "review" && o.subjectId === subject?.id && o.status === "confirmed" && o.receipt.outcome === "succeeded"), "la Review del HEAD nuevo corrió");
 assert.equal(pauseOf(state), undefined, "no pausa");
 assert.equal(gh.pull.merged, true); assert.deepEqual(puts(gh).map(args => args.find(a => a.startsWith("sha="))), [`sha=${newHead}`]);
});

// La Review GHA del HEAD nuevo: el workflow lee `pull.base.sha` de GitHub al correr, y OMI exige esa misma base antes de
// despachar (lifecycle-gha-review) y al leer el recibo. Los puertos leen el PR falso en vivo, como el runtime real.
function liveGhaReview(checkout: Parameters<typeof persistGhaReviewRequest>[0], gh: FakeGitHub, first: string): NonNullable<LifecyclePorts["ghaReview"]> {
 return (state: WorkflowV2, id: string) => {
  const s = enabled(state), op = s.operations.find(o => o.id === id)!, subject = s.subjects.find(x => x.id === op.subjectId)!, workflowSha = "e".repeat(40);
  const request = { repo: s.root.repo, pr: subject.number, headSha: subject.headSha, baseSha: gh.pull.base, correlationId: op.correlationId, createdAfter: new Date(Date.parse(op.history[0]!.at) - 300000).toISOString(), workflow: { id: 7, path: ".github/workflows/claude-review.yml", ref: "main", sha: workflowSha } };
  const run = { id: 1001, workflow_id: 7, path: request.workflow.path, head_sha: workflowSha, head_branch: "main", event: "workflow_dispatch", display_title: `omi-review-v1 PR #${subject.number} ${op.correlationId}`, run_attempt: 1, status: "completed", conclusion: "success", created_at: new Date().toISOString(), repository: { full_name: s.root.repo } };
  const findings = subject.headSha === first ? [{ id: "M1", severity: "medium", message: "Falta cubrir el valor 3", path: "value.cjs", line: 1 }] : [];
  let clock = 0;
  return { request, ports: { runner: fakeRunner(), timeoutSeconds: 60, now: () => clock, wait: async () => { clock += 10000; }, signal: AbortSignal.timeout(10000), beforeDispatch: async () => {},
   recordRequest: input => persistGhaReviewRequest(checkout, 42, id, input), listRuns: async () => [run],
   loadArtifact: async () => JSON.stringify({ version: 1, contract: "omi-review-v1", repo: request.repo, pr: request.pr, headSha: request.headSha, baseSha: gh.pull.base, diffBaseSha: request.baseSha, workflowSha, materialHash: "f".repeat(64), correlationId: request.correlationId, runId: 1001, runAttempt: 1, fileCount: 1, materialComplete: true, state: "complete", verdict: findings.length ? "findings" : "pass", findings }),
   currentSubject: async () => ({ repo: request.repo, pr: request.pr, headSha: gh.pull.head(), baseSha: gh.pull.base }) } };
 };
}
test("main avanza y después hay un push de corrección, con Review GHA: el HEAD nuevo se revisa con la base que informa GitHub y Land mergea", async t => {
 let ports: LifecyclePorts["ghaReview"]; const seen: { state: WorkflowV2; id: string }[] = [];
 const { f, gh, head } = await continuityFixture(t, { historical: true, foundations: { arranque: "auto", receta: "auto", push_pr: "auto" }, lifecycle: { ghaReview: (state, id) => { seen.push({ state, id }); return ports?.(state, id); } },
  change: block => { block.continuity = { ...autoContinuity }; block.review = { mode: "auto", provider: { kind: "gha", workflow: "claude-review.yml", ref: "main", contract: "omi-review-v1" }, timeoutSeconds: 60 }; block.corrections.mode = "ask"; block.land.mode = "auto"; } });
 ports = liveGhaReview(f.checkout, gh, head);
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("adopt");
 assert.equal((await f.state()).phase, "implement", "la Review GHA abrió la ronda");
 gh.main = MAIN;
 const newHead = await correctValue(f);
 gh.reviews.push({ id: 602, login: "ada", state: "APPROVED", commit_id: newHead, body: "" });
 await f.action(correctedAll(await f.state()));
 const state = await f.state(), s = enabled(state), subject = pushedSubject(state, newHead);
 const review = s.operations.find(o => o.kind === "review" && o.subjectId === subject?.id);
 assert.equal(review?.status === "confirmed" && review.receipt.outcome, "succeeded", "la Review GHA del HEAD nuevo corrió, sin pausar con error");
 assert.equal(review?.providerRequest?.baseSha, MAIN, "despachada con la base que informa GitHub tras el push");
 assert.equal(pauseOf(state), undefined); assert.equal(gh.pull.merged, true);
 // El request real (sin los puertos del test) sale del estado con la misma base.
 const reserved = seen.find(x => enabled(x.state).operations.find(o => o.id === x.id)?.subjectId === subject?.id);
 assert.ok(reserved, "la Review del HEAD nuevo pidió sus puertos");
 const client = new GitHubReadClient({ repo: "acme/app", cwd: f.checkout.root, delay: async () => {}, runner: fakeRunner((_command, args) => {
  const endpoint = args.find(a => a.startsWith("repos/")) ?? "";
  const body = endpoint.endsWith("/actions/workflows/claude-review.yml") ? { id: 7, path: ".github/workflows/claude-review.yml", state: "active" } : endpoint.endsWith("/git/ref/heads/main") ? { object: { type: "commit", sha: "e".repeat(40) } } : undefined;
  return body ? { stdout: `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}` } : gh.handle(args, undefined) ?? { code: 1, stdout: "" };
 }) });
 assert.equal((await resolveGhaReviewRequest(reserved.state, reserved.id, client, AbortSignal.timeout(5000))).baseSha, MAIN);
});

// Un estado guardado por la versión anterior: sin main movido, el recibo del push es el de siempre y Land aterriza igual.
test("sin main movido, el push guarda el recibo de siempre y /omi-work land aterriza", async t => {
 const { f, gh, head } = await continuityFixture(t, { historical: true, foundations: { arranque: "auto", receta: "auto", push_pr: "auto" },
  change: block => { block.continuity = { ...autoContinuity, land: "manual" }; block.review.mode = "auto"; block.corrections.mode = "ask"; block.land.mode = "auto"; } });
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("adopt");
 const newHead = await correctValue(f);
 gh.inline.length = 0; gh.reviews.push({ id: 602, login: "ada", state: "APPROVED", commit_id: newHead, body: "" });
 await f.action(correctedAll(await f.state()));
 const push = enabled(await f.state()).operations.find(o => o.kind === "push");
 assert.equal(push?.status === "confirmed" && push.receipt.externalId, `pull:42:${newHead}`, "el formato de antes, byte a byte");
 assert.equal(gh.pull.merged, false, "Land manual espera el comando");
 await f.command("land");
 assert.equal(gh.pull.merged, true);
});
