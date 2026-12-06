// El corrector post-PR responde por cada hallazgo de la ronda al marcar verified: corrected o refuted con motivo.
// Host real, Git temporal, GitHub, KB y modelo falsos, sin red.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import type { Workflow } from "../src/harness/model.ts";
import type { LifecycleConfig } from "../src/harness/lifecycle-schema.ts";
import { REFUTED_MARKER } from "../src/harness/refuted-note.ts";
import { autoContinuity, continuityFixture, roundFindingIds } from "./helpers/lifecycle-continuity.ts";
import { lifecycleLines } from "../src/harness/lifecycle-progress.ts";

type Fixture = Awaited<ReturnType<typeof continuityFixture>>;
const AUTO = { arranque: "auto", receta: "auto", push_pr: "auto" } as const;
const enabled = (state: Workflow) => {
 assert.ok(state.version === 2 && state.lifecycle.status === "enabled", "lifecycle habilitado");
 return state.lifecycle;
};
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MOTIVO = "value.cjs ya devuelve 2, que es lo que pide el issue";
const pauseOf = (state: Workflow) => state.version === 2 ? state.continuityPause : undefined;
/** Review local con un modelo falso: la primera Review devuelve `findings`; las siguientes, ninguno. */
function localReview({ f }: Fixture, findings: { id: string; severity: string; message: string }[]): void {
 Reflect.set(f.context, "model", { provider: "mock", id: "mock", contextWindow: 200000 });
 let calls = 0;
 Reflect.set(f.context.modelRegistry, "streamSimple", () => ({ result: async () => {
  const reply = calls++ === 0 ? { verdict: "findings", findings: findings.map(x => ({ ...x, path: null, line: null })) } : { verdict: "pass", findings: [] };
  return { role: "assistant", provider: "mock", model: "mock", stopReason: "stop", usage: { input: 10, output: 10, totalTokens: 20, cacheRead: 0, cacheWrite: 0 }, content: [{ type: "text", text: JSON.stringify(reply) }] };
 } }));
}
type Rules = { dudas: "preguntar" | "decidir" | "decidir_tras_receta"; rendirse: "frenar" | "seguir" | "seguir_salvo_security"; incierta: "frenar" };
async function round(t: Parameters<typeof continuityFixture>[0], change: (block: LifecycleConfig) => void, rules?: Rules, commentTimeoutMs?: number): Promise<Fixture> {
 return continuityFixture(t, { historical: true, foundations: AUTO, ...(rules ? { rules } : {}), ...(commentTimeoutMs ? { commentTimeoutMs } : {}), change: block => { block.review.mode = "auto"; block.corrections.mode = "ask"; change(block); } });
}
const refutedNotes = ({ gh }: Fixture) => gh.notes.filter(n => n.startsWith("<!-- omi-development:refuted id=correction:"));
const autonomyNotes = ({ gh }: Fixture) => gh.notes.filter(n => n.startsWith("<!-- omi-development:autonomy"));
/** La protección de main sin reviews humanas requeridas: Land no espera una aprobación en GitHub. */
function withoutRequiredReviews({ gh }: Fixture): void {
 const handle = gh.handle;
 gh.handle = (args, input) => {
  const result = handle(args, input);
  return result && args.some(arg => arg.endsWith("/branches/main/protection")) ? { ...result, stdout: result.stdout.replace(/,"required_pull_request_reviews":\{[^}]*\}/, "") } : result;
 };
}

test("verified en una ronda post-PR: sin cubrir cada hallazgo, con ids ajenos o repetidos o refuted sin motivo, se rechaza y dice cuáles", async t => {
 const fixture = await round(t, block => { block.continuity = { ...autoContinuity, land: "manual" }; });
 const { f, gh, head } = fixture;
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 }, { id: 502, body: "Renombrar value", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("adopt");
 const [a = "", b = ""] = roundFindingIds(await f.state());
 assert.ok(a && b, "la ronda agrupó los dos hallazgos");
 const rejected = (findings: unknown, pattern: RegExp) => assert.rejects(f.action({ action: "verified", ...(findings === undefined ? {} : { findings }) }), pattern);
 await rejected(undefined, new RegExp(`Faltan: ${escape(a)}, ${escape(b)}\\.`));
 await rejected([{ id: a, disposition: "corrected" }], new RegExp(`Faltan: ${escape(b)}\\.`));
 await rejected([{ id: a, disposition: "corrected" }, { id: b, disposition: "corrected" }, { id: "ajeno", disposition: "corrected" }], /Sobran \(no son de la ronda\): ajeno\./);
 await rejected([{ id: a, disposition: "corrected" }, { id: a, disposition: "refuted", reason: MOTIVO }, { id: b, disposition: "corrected" }], new RegExp(`Repetidos: ${escape(a)}\\.`));
 for (const reason of [undefined, "   "]) await rejected([{ id: a, disposition: "corrected" }, { id: b, disposition: "refuted", ...(reason === undefined ? {} : { reason }) }], new RegExp(`refuted sin reason: ${escape(b)}\\.`));
 const state = await f.state(), last = enabled(state).corrections?.at(-1);
 assert.equal(last?.status, "coding"); assert.equal(last?.declared, undefined, "un rechazo no guarda nada");
 assert.equal(state.phase, "implement");
 // Declarar corregido sin el commit de la ronda tampoco cierra: lo dice.
 await rejected([{ id: a, disposition: "corrected" }, { id: b, disposition: "refuted", reason: MOTIVO }], /no tiene commit/);
});

test("findings fuera de una ronda post-PR se rechaza: no hay hallazgos que declarar", async t => {
 const { f, gh, head } = await round(t, block => { block.continuity = { ...autoContinuity, fix: "manual", land: "manual" }; });
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("adopt");
 assert.equal((await f.state()).phase, "review", "fix manual: sin ronda en curso");
 await assert.rejects(f.action({ action: "verified", findings: [{ id: "cualquiera", disposition: "corrected" }] }), /findings sólo vale en verified de una ronda de corrección post-PR/);
});

/** Review local con Land y la cadena en auto, y main sin reviews humanas requeridas: lo único que puede frenar el merge son
 * los hallazgos. Es el caso de la revisión adversarial de PR-BC2. */
async function landsAlone(t: Parameters<typeof continuityFixture>[0], rules: Rules, findings: { id: string; severity: string; message: string }[], commentTimeoutMs?: number): Promise<Fixture> {
 const fixture = await round(t, block => { block.review.provider = { kind: "local" }; block.continuity = { ...autoContinuity }; block.land.mode = "auto"; }, rules, commentTimeoutMs);
 localReview(fixture, findings); withoutRequiredReviews(fixture);
 return fixture;
}
test("Al rendirse = frenar: un high refutado espera a una persona; la cadena pausa y no mergea", async t => {
 const fixture = await landsAlone(t, { dudas: "preguntar", rendirse: "frenar", incierta: "frenar" }, [{ id: "F1", severity: "high", message: "El test no cubre el valor 4" }]);
 const { f, gh } = fixture;
 await f.command("adopt");
 const [id = ""] = roundFindingIds(await f.state());
 await f.action({ action: "verified", findings: [{ id, disposition: "refuted", reason: MOTIVO }] });
 const state = await f.state();
 assert.equal(enabled(state).ledger.find(x => x.id === id)?.dispositions.at(-1)?.status, "human-required");
 assert.equal(gh.pull.merged, false, "la palabra del corrector no deja pasar más que Al rendirse");
 assert.equal(pauseOf(state)?.reason, "human-required");
 assert.match(refutedNotes(fixture)[0] ?? "", /high · \*\*espera a una persona\*\*/);
});

// Tras cerrar sin commit con algo que espera a una persona, /omi-work fix lo rechaza (mismo HEAD) y /omi-work review sólo
// relee. La pausa y Land lo dicen y dan la salida real, en vez de mandar a fix o review en círculo.
const SAME_HEAD_HELD = "La última ronda cerró sin commit sobre este HEAD: OMI no abre otra y /omi-work review sólo relee. Decidilo vos: para mergearlo, mergeá en GitHub y corré /omi-work land, que lo registra; para corregirlo a mano, salí con /omi-work stop.";
test("cierre sin commit con un hallazgo que espera a una persona: la pausa y /omi-work land dicen la salida real", async t => {
 const fixture = await landsAlone(t, { dudas: "preguntar", rendirse: "frenar", incierta: "frenar" }, [{ id: "F1", severity: "high", message: "El test no cubre el valor 4" }]);
 const { f, gh } = fixture;
 await f.command("adopt");
 const [id = ""] = roundFindingIds(await f.state());
 await f.action({ action: "verified", findings: [{ id, disposition: "refuted", reason: MOTIVO }] });
 assert.equal(pauseOf(await f.state())?.detail, SAME_HEAD_HELD);
 assert.ok(f.messages.includes(`Continuidad en pausa · Un hallazgo necesita una decisión humana: revisalo en /omi-progress y decidí cómo seguir · Detalle: ${SAME_HEAD_HELD}`), f.messages.slice(-3).join("\n"));
 const before = f.messages.length;
 await f.command("land");
 assert.ok(f.messages.slice(before).includes(`Land bloqueado: ${id}: pendiente, requiere humano o disposición obsoleta. ${SAME_HEAD_HELD}`), f.messages.slice(before).join("\n"));
 assert.equal(gh.pull.merged, false);
});

test("Al rendirse = seguir_salvo_security: refutar todo cierra la ronda sin commit ni push, un high sigue a Land y el PR lo anota", async t => {
 const fixture = await landsAlone(t, { dudas: "preguntar", rendirse: "seguir_salvo_security", incierta: "frenar" }, [{ id: "F1", severity: "medium", message: "Falta cubrir el valor 3" }, { id: "F2", severity: "high", message: "El test no cubre el valor 4" }]);
 const { f, gh, head } = fixture;
 await f.command("adopt");
 const started = await f.state(); assert.equal(started.phase, "implement", f.messages.join("\n"));
 const ids = roundFindingIds(started); assert.equal(ids.length, 2);
 await f.action({ action: "verified", findings: ids.map(id => ({ id, disposition: "refuted", reason: MOTIVO })) });
 const state = await f.state(), s = enabled(state), closed = s.corrections?.at(-1);
 assert.ok(closed?.status === "verified" && closed.head === head && closed.newSubjectId === closed.subjectId, "cerrada sobre el mismo HEAD");
 assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.checkout.root, encoding: "utf8" }).trim(), head, "sin commit");
 assert.equal(f.remote.pushed.get(f.checkout.branch), undefined, "sin push");
 assert.ok(!s.operations.some(o => o.kind === "push"), "no se pidió push de un HEAD que no cambió");
 assert.ok(s.operations.every(o => o.status === "confirmed"), "ninguna operación abierta");
 assert.equal(s.budget.roundsUsed, 1, "la ronda cuenta");
 for (const id of ids) assert.equal(s.ledger.find(x => x.id === id)?.dispositions.at(-1)?.status, "deferred", id);
 assert.equal(gh.pull.merged, true, "nada bloquea: la cadena siguió a Land");
 const [note, ...extra] = refutedNotes(fixture);
 assert.ok(note && !extra.length, "una sola nota de lo refutado");
 assert.match(note, /Hallazgos refutados · ronda 1/); assert.ok(note.includes("value.cjs ya devuelve 2"), "con el motivo");
 assert.match(note, /Falta cubrir el valor 3/); assert.match(note, /medium · diferido/); assert.match(note, /high · diferido/);
});

// El marcador de la nota sólo cuenta si es de la cuenta de OMI: el id de la ronda es predecible. Ej.: mallory copia
// `<!-- omi-development:refuted id=<ronda> -->` antes de que OMI comente; OMI publica la suya igual. Si ya es de OMI
// ("author" en el fake, la cuenta de `gh`), no la repite.
for (const [who, login] of [["de otra persona", "mallory"], ["de la cuenta de OMI", "author"]] as const) test(`nota de lo refutado: ya hay un comentario ${who} con su marcador exacto: ${login === "author" ? "no la duplica" : "OMI publica la suya igual"}`, async t => {
 const fixture = await landsAlone(t, { dudas: "preguntar", rendirse: "seguir_salvo_security", incierta: "frenar" }, [{ id: "F1", severity: "medium", message: "Falta cubrir el valor 3" }]);
 const { f, gh } = fixture;
 await f.command("adopt");
 const started = await f.state(), op = enabled(started).corrections?.at(-1)?.operationId ?? "";
 assert.ok(op, "la ronda está abierta");
 gh.comments.push({ id: 900, login, body: `<!-- omi-development:refuted id=${op} -->\nYa lo anoté yo` });
 await f.action({ action: "verified", findings: roundFindingIds(started).map(id => ({ id, disposition: "refuted", reason: MOTIVO })) });
 const marked = gh.comments.filter(c => REFUTED_MARKER.exec(c.body)?.[1] === op);
 assert.deepEqual(marked.map(c => c.login), login === "author" ? ["author"] : ["mallory", "author"]);
 assert.equal(refutedNotes(fixture).length, login === "author" ? 0 : 1, "OMI publica a lo sumo una, la suya");
});

// Un `gh api` colgado al publicar la nota de lo refutado no traba la cadena: el POST tiene plazo (15 s; acá 50 ms) y,
// vencido, es un fallo más: avisa, cada motivo queda en el estado y la cadena sigue a Land.
test("la nota de lo refutado con un POST que nunca responde: vence el plazo, avisa y la cadena sigue a Land", { timeout: 30_000 }, async t => {
 const fixture = await landsAlone(t, { dudas: "preguntar", rendirse: "seguir_salvo_security", incierta: "frenar" }, [{ id: "F1", severity: "medium", message: "Falta cubrir el valor 3" }], 50);
 const { f, gh } = fixture, handle = gh.handle; let hung = 0;
 gh.handle = (args, input) => args.includes("POST") && String(JSON.parse(input ?? "{}").body ?? "").startsWith("<!-- omi-development:refuted") ? (hung++, { stdout: "", hang: true }) : handle(args, input);
 await f.command("adopt");
 const ids = roundFindingIds(await f.state());
 await f.action({ action: "verified", findings: ids.map(id => ({ id, disposition: "refuted", reason: MOTIVO })) });
 // Uno al cerrar la ronda y otro de Land, que reintenta la nota antes de mergear: cada uno vence su plazo y avisa.
 assert.equal(hung, 2);
 assert.ok(f.messages.some(m => /^No se pudo anotar en el PR #42 lo que refutó el corrector \(GitHub no confirmó el comentario\)\./.test(m)), f.messages.join("\n"));
 assert.ok(f.messages.includes("No se pudo anotar en el PR #42 lo que refutó el corrector (GitHub no confirmó el comentario). El motivo de cada uno está en /omi-progress. Land sigue sin la nota; si esta vez no mergea, el próximo /omi-work land la vuelve a intentar."), f.messages.join("\n"));
 assert.deepEqual(refutedNotes(fixture), []);
 assert.equal(gh.pull.merged, true, "un POST colgado no traba Land");
});

// OMI no decide sola volver a corregir lo que su corrector acaba de refutar: pausa y espera a una persona, sin el comentario
// «OMI decidió sola» y sin intentar otra ronda sobre el mismo HEAD (que chocaba con la ronda cerrada y daba un error falso).
for (const dudas of ["decidir", "decidir_tras_receta"] as const) for (const source of ["local critical", "comentario de GitHub"] as const) {
 test(`Dudas = ${dudas}: un ${source} refutado sin commit pausa en human-required, sin decidir solo; /omi-work fix lo explica`, async t => {
  const rules: Rules = { dudas, rendirse: "seguir_salvo_security", incierta: "frenar" };
  const fixture = source === "local critical"
   ? await landsAlone(t, rules, [{ id: "F1", severity: "critical", message: "Expone el token en el log" }])
   : await round(t, block => { block.continuity = { ...autoContinuity }; block.land.mode = "auto"; }, rules);
  const { f, gh, head } = fixture;
  if (source === "comentario de GitHub") gh.inline.push({ id: 501, body: "Expone el token en el log", commit_id: head, path: "value.cjs", line: 1 });
  await f.command("adopt");
  const [id = ""] = roundFindingIds(await f.state());
  await f.action({ action: "verified", findings: [{ id, disposition: "refuted", reason: MOTIVO }] });
  const state = await f.state(), s = enabled(state);
  assert.equal(s.ledger.find(x => x.id === id)?.dispositions.at(-1)?.status, "human-required");
  assert.equal(pauseOf(state)?.reason, "human-required", f.messages.slice(-3).join("\n"));
  assert.deepEqual(autonomyNotes(fixture), [], "sin «OMI decidió sola»");
  assert.ok(!(state.version === 2 && state.autonomy?.some(a => a.brake === "human-required")), "ni una decisión sola en el estado");
  assert.equal(s.budget.roundsUsed, 1, "no abrió otra ronda");
  assert.equal(gh.pull.merged, false);
  assert.ok(!f.messages.some(m => /incierto|duplicado/.test(m)), "sin el error falso de efecto incierto");
  // A mano, sobre el mismo HEAD: no puede abrir otra ronda y lo dice, sin culpar a un efecto incierto.
  const before = f.messages.length;
  await f.command("fix");
  const said = f.messages.slice(before).join("\n");
  assert.match(said, /mismo HEAD/); assert.match(said, /\/omi-work stop/); assert.doesNotMatch(said, /incierto|duplicado/);
  const after = await f.state();
  assert.equal(enabled(after).budget.roundsUsed, 1, "el rechazo no gasta una ronda");
  assert.ok(enabled(after).operations.every(o => o.status === "confirmed"), "ni deja una operación abierta");
 });
}

test("un comentario de GitHub (sin severidad) refutado espera a una persona: la cadena pausa y no mergea", async t => {
 const fixture = await round(t, block => { block.continuity = { ...autoContinuity }; block.land.mode = "auto"; });
 const { f, gh, head } = fixture;
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("adopt");
 const [id = ""] = roundFindingIds(await f.state());
 await f.action({ action: "verified", findings: [{ id, disposition: "refuted", reason: MOTIVO }] });
 const state = await f.state(), s = enabled(state);
 assert.equal(s.ledger.find(x => x.id === id)?.dispositions.at(-1)?.status, "human-required");
 assert.equal(pauseOf(state)?.reason, "human-required");
 assert.equal(gh.pull.merged, false, "refutar no es un atajo para mergear");
 assert.ok(!gh.mutations.some(m => m.some(arg => /merge|ready/.test(arg))), "ni ready ni merge");
 assert.match(refutedNotes(fixture)[0] ?? "", /espera a una persona/);
});

/** El corrector cubre el valor 3 en el paso C de la ronda en curso: rojo, verde, commit y el D. Devuelve el HEAD nuevo. */
async function coverValue3({ f }: Fixture): Promise<string> {
 const step = (await f.state()).steps.at(-1); assert.ok(step);
 await f.action({ action: "step", id: step.id });
 await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 3);\n');
 await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: step.id });
 await f.write("value.cjs", "module.exports = 3;\n");
 await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: step.id });
 await f.invoke("omi_workflow_commit", { stepId: step.id, message: "fix: cubrir el valor 3", paths: ["value.cjs", "test.cjs"] });
 await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
 return execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.checkout.root, encoding: "utf8" }).trim();
}
const twoComments = ({ gh, head }: Fixture) => gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 }, { id: 502, body: "Renombrar value", commit_id: head, path: "value.cjs", line: 1 });

test("ronda que corrige uno y refuta otro: push del commit, corregido sólo el declarado y el refutado anotado en el PR", async t => {
 const fixture = await round(t, block => { block.continuity = { ...autoContinuity, review: "manual", land: "manual" }; });
 const { f } = fixture;
 twoComments(fixture);
 await f.command("adopt"); await f.command("review");
 const ids = roundFindingIds(await f.state()), [fix = "", keep = ""] = ids;
 const newHead = await coverValue3(fixture);
 await f.action({ action: "verified", findings: [{ id: fix, disposition: "corrected" }, { id: keep, disposition: "refuted", reason: "Renombrar no es parte del issue" }] });
 const s = enabled(await f.state());
 assert.equal(f.remote.pushed.get(f.checkout.branch), newHead, "el commit se publicó");
 assert.deepEqual(ids.map(id => s.ledger.find(x => x.id === id)?.dispositions.at(-1)?.status), ["corrected", "human-required"], "sólo el declarado queda corregido; el refutado sin severidad espera a una persona");
 const note = refutedNotes(fixture)[0] ?? "";
 assert.ok(note.includes(keep) || note.includes(escape(keep)), "nombra el refutado"); assert.ok(!note.includes(`${fix}\``), "no nombra el corregido");
 assert.match(note, /Renombrar no es parte del issue/);
});

// Revisión de #130: lo refutado que espera a una persona pausa también tras una ronda CON commit. La Review del HEAD nuevo
// vuelve a observar el comentario de GitHub y su disposición queda obsoleta: antes OMI abría sola las rondas 2 y 3 sobre lo
// mismo (accepted>human-required>accepted>…), con su «OMI decidió sola», hasta agotarlas. Una persona sí puede pedirla.
test("Dudas = decidir y Al rendirse = frenar: lo refutado en una ronda con commit pausa tras la Review del HEAD nuevo; /omi-work fix lo reabre a mano", async t => {
 const fixture = await continuityFixture(t, { historical: true, foundations: AUTO, rules: { dudas: "decidir", rendirse: "frenar", incierta: "frenar" }, change: block => {
  block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.corrections.mode = "auto"; block.land.mode = "auto";
 } });
 const { f, gh } = fixture;
 twoComments(fixture);
 await f.command("adopt");
 const [fix = "", keep = ""] = roundFindingIds(await f.state());
 assert.equal(enabled(await f.state()).corrections?.at(-1)?.scopeSource, "decided", "la ronda 1 la abrió OMI sola");
 const decided = autonomyNotes(fixture).length, newHead = await coverValue3(fixture);
 await f.action({ action: "verified", findings: [{ id: fix, disposition: "corrected" }, { id: keep, disposition: "refuted", reason: "Renombrar no es parte del issue" }] });
 const state = await f.state(), s = enabled(state), held = s.ledger.find(x => x.id === keep);
 assert.equal(f.remote.pushed.get(f.checkout.branch), newHead, "el commit se publicó");
 assert.ok(s.operations.some(o => o.kind === "review" && o.subjectId === s.currentSubject && o.status === "confirmed"), "la Review del HEAD nuevo corrió");
 assert.equal(held?.observations.at(-1)?.subjectId, s.currentSubject, "y volvió a observar el comentario refutado");
 assert.deepEqual(held?.dispositions.map(d => d.status), ["accepted", "human-required"]);
 assert.equal(pauseOf(state)?.reason, "human-required", f.messages.slice(-3).join("\n"));
 assert.equal(pauseOf(state)?.detail, undefined, "con commit /omi-work fix sí la reabre: la pausa de siempre");
 assert.equal(s.budget.roundsUsed, 1, "sin ronda 2 automática");
 assert.equal(autonomyNotes(fixture).length, decided, "sin otro «OMI decidió sola»");
 assert.equal(gh.pull.merged, false);
 const landed = f.messages.length;
 await f.command("land");
 assert.match(f.messages.slice(landed).join("\n"), /^Land bloqueado por hallazgos u operaciones pendientes: .+\. Usá \/omi-work fix o \/omi-work review\.$/m, "fuera del cierre sin commit, Land manda a fix como siempre");
 // Una persona decide corregirlo: /omi-work fix primero confirma el ya corregido que la Review volvió a observar y dice
 // que queda uno; el segundo /omi-work fix pregunta «Corregir» y abre la ronda 2 con su sí.
 const said = f.messages.length;
 await f.command("fix");
 assert.deepEqual(f.messages.slice(said), ["Quedan 1 hallazgo(s): /omi-work fix para corregirlos.", "Continuidad en pausa · Un hallazgo necesita una decisión humana: revisalo en /omi-progress y decidí cómo seguir"],
  "la cadena no lo corrige sola: sigue esperando a la persona");
 await f.command("fix");
 assert.ok(f.prompts.some(p => p === "Corregir 1 hallazgo(s) en el PR #42"), "le preguntó a la persona");
 const after = enabled(await f.state()), second = after.corrections?.at(-1);
 assert.equal(after.budget.roundsUsed, 2); assert.equal(second?.scopeSource, "person");
 assert.ok(second?.findings.some(x => x.id === keep), "la ronda de la persona incluye el refutado");
});

// Revisión de #132: la nota de lo refutado se publica al cerrar la ronda; si GitHub falla o la sesión se corta antes, Land la
// vuelve a intentar antes de mergear, como el comentario de cada Review. El marcador de la cuenta de OMI evita duplicarla.
const isRefutedPost = (args: string[], input: string | undefined) => args.includes("POST") && String(JSON.parse(input ?? "{}").body ?? "").startsWith("<!-- omi-development:refuted");
/** Falla los primeros `failures` POST de la nota con un 502 y anota el orden de notas y merges. */
function flakyNote({ gh }: Fixture, failures: number): { order: string[]; left: () => number } {
 const handle = gh.handle, order: string[] = [];
 gh.handle = (args, input) => {
  if (isRefutedPost(args, input)) { if (failures > 0) { failures--; return { code: 1, stdout: "HTTP/2.0 502 Bad Gateway\r\nContent-Type: application/json\r\n\r\n{}" }; } order.push("nota"); }
  if (args.includes("PUT")) order.push("merge");
  return handle(args, input);
 };
 return { order, left: () => failures };
}
const NOTE_FAILED = "No se pudo anotar en el PR #42 lo que refutó el corrector (GitHub no confirmó el comentario). El motivo de cada uno está en /omi-progress. Land lo vuelve a intentar antes de mergear.";
for (const failures of [1, 0]) test(`nota de lo refutado ${failures ? "que falló al cerrar la ronda: Land la publica una sola vez antes de mergear" : "ya publicada: Land no la duplica"}`, async t => {
 const fixture = await landsAlone(t, { dudas: "preguntar", rendirse: "seguir_salvo_security", incierta: "frenar" }, [{ id: "F1", severity: "medium", message: "Falta cubrir el valor 3" }]);
 const { f, gh } = fixture, flaky = flakyNote(fixture, failures);
 await f.command("adopt");
 await f.action({ action: "verified", findings: roundFindingIds(await f.state()).map(id => ({ id, disposition: "refuted", reason: MOTIVO })) });
 assert.equal(flaky.left(), 0);
 assert.equal(f.messages.includes(NOTE_FAILED), failures > 0, f.messages.join("\n"));
 assert.equal(gh.pull.merged, true);
 assert.deepEqual(flaky.order, ["nota", "merge"], "una sola nota, antes del merge");
 assert.equal(refutedNotes(fixture).length, 1);
});
test("nota de lo refutado perdida en una ronda con commit y la sesión reabierta con la ronda ya verified: Land la publica una sola vez antes de mergear", async t => {
 const fixture = await round(t, block => { block.review.provider = { kind: "local" }; block.continuity = { ...autoContinuity, fix: "manual", land: "manual" }; block.land.mode = "auto"; }, { dudas: "preguntar", rendirse: "seguir_salvo_security", incierta: "frenar" });
 localReview(fixture, [{ id: "M1", severity: "medium", message: "Falta cubrir el valor 3" }, { id: "M2", severity: "medium", message: "Renombrar value" }]); withoutRequiredReviews(fixture);
 const { f, gh } = fixture, flaky = flakyNote(fixture, 1);
 await f.command("adopt"); await f.command("fix");
 const ids = roundFindingIds(await f.state()), state = await f.state();
 const valor3 = enabled(state).ledger.find(x => ids.includes(x.id) && /valor 3/.test(x.observations.at(-1)?.text ?? ""))?.id ?? "", other = ids.find(id => id !== valor3) ?? "";
 await coverValue3(fixture);
 await f.action({ action: "verified", findings: [{ id: valor3, disposition: "corrected" }, { id: other, disposition: "refuted", reason: MOTIVO }] });
 // /omi-work fix verifica la ronda e intenta la nota (falla); al push le dicen que no: la ronda queda verified sin push.
 f.remote.confirmations = false; await f.command("fix").catch(() => {});
 assert.equal(enabled(await f.state()).corrections?.at(-1)?.status, "verified"); assert.equal(f.remote.pushed.get(f.checkout.branch), undefined);
 assert.ok(f.messages.includes(NOTE_FAILED), f.messages.join("\n"));
 // Sesión reabierta: /omi-work fix entra con la ronda ya verified y sólo publica el push; la nota la publica Land.
 await f.attach(); f.remote.confirmations = true;
 await f.command("fix");
 assert.ok(f.remote.pushed.get(f.checkout.branch), "el push salió");
 const pushed = enabled(await f.state());
 if (!pushed.operations.some(o => o.kind === "review" && o.subjectId === pushed.currentSubject)) await f.command("review");
 assert.deepEqual(flaky.order, [], "el push no la publica");
 await f.command("land");
 assert.equal(gh.pull.merged, true, f.messages.slice(-3).join("\n"));
 assert.deepEqual(flaky.order, ["nota", "merge"]); assert.equal(refutedNotes(fixture).length, 1);
});
// /omi-progress muestra el motivo de cada refutado: es el lugar que nombra el aviso cuando la nota no llega al PR.
test("lo refutado y su motivo se ven en /omi-progress", async t => {
 const fixture = await landsAlone(t, { dudas: "preguntar", rendirse: "frenar", incierta: "frenar" }, [{ id: "F1", severity: "high", message: "El test no cubre el valor 4" }]);
 const { f } = fixture;
 await f.command("adopt");
 const [id = ""] = roundFindingIds(await f.state());
 await f.action({ action: "verified", findings: [{ id, disposition: "refuted", reason: MOTIVO }] });
 const lines = lifecycleLines(await f.state());
 assert.ok(lines.includes(`Refutado en la ronda 1: ${id} · high · espera a una persona · motivo: ${MOTIVO}`), lines.join("\n"));
});

// La salida que da el cierre sin commit («mergeá en GitHub y corré /omi-work land, que lo registra») funciona de punta a punta:
// con un critical esperando a una persona, el merge externo se registra aunque Land no podría mergear.
test("cierre sin commit con un critical que espera a una persona: la persona mergea en GitHub y /omi-work land registra el merge", async t => {
 const fixture = await landsAlone(t, { dudas: "preguntar", rendirse: "seguir_salvo_security", incierta: "frenar" }, [{ id: "C1", severity: "critical", message: "Expone el token en el log" }]);
 const { f, gh } = fixture;
 await f.command("adopt");
 await f.action({ action: "verified", findings: roundFindingIds(await f.state()).map(id => ({ id, disposition: "refuted", reason: MOTIVO })) });
 assert.equal(pauseOf(await f.state())?.reason, "human-required"); assert.equal(pauseOf(await f.state())?.detail, SAME_HEAD_HELD);
 assert.equal(gh.pull.merged, false);
 gh.pull.merged = true; gh.pull.mergeSha = "c".repeat(40);
 await f.command("land");
 const s = enabled(await f.state());
 assert.deepEqual(s.merges?.map(m => [m.mergeSha, m.source]), [["c".repeat(40), "external"]], f.messages.slice(-3).join("\n"));
 assert.equal(gh.mutations.filter(args => args.includes("PUT")).length, 0, "OMI no mergeó");
 assert.ok(!["review", "ready", "land"].includes(s.stage), `el lifecycle dejó Land: ${s.stage}`);
});
