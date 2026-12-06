// El corrector post-PR responde por cada hallazgo de la ronda al marcar verified: corrected o refuted con motivo.
// Host real, Git temporal, GitHub, KB y modelo falsos, sin red.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import type { Workflow } from "../src/harness/model.ts";
import type { LifecycleConfig } from "../src/harness/lifecycle-schema.ts";
import { autoContinuity, continuityFixture, roundFindingIds } from "./helpers/lifecycle-continuity.ts";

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
async function round(t: Parameters<typeof continuityFixture>[0], change: (block: LifecycleConfig) => void): Promise<Fixture> {
 return continuityFixture(t, { historical: true, foundations: AUTO, change: block => { block.review.mode = "auto"; block.corrections.mode = "ask"; change(block); } });
}
const refutedNotes = ({ gh }: Fixture) => gh.notes.filter(n => n.startsWith("<!-- omi-development:refuted id=correction:"));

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

test("refutar todo cierra la ronda sin commit ni push, la cadena sigue a Land y el PR anota lo refutado", async t => {
 const fixture = await round(t, block => { block.review.provider = { kind: "local" }; block.continuity = { ...autoContinuity }; block.land.mode = "auto"; });
 const { f, gh, head } = fixture;
 localReview(fixture, [{ id: "F1", severity: "medium", message: "Falta cubrir el valor 3" }, { id: "F2", severity: "high", message: "El test no cubre el valor 4" }]);
 // La review que exige la política del repo: sin ella Land pausa por otra cosa y el test no probaría nada.
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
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
 assert.match(note, /Falta cubrir el valor 3/); assert.match(note, /medium · diferido/);
});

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

test("ronda que corrige uno y refuta otro: push del commit, corregido sólo el declarado y el refutado anotado en el PR", async t => {
 const fixture = await round(t, block => { block.continuity = { ...autoContinuity, review: "manual", land: "manual" }; });
 const { f, gh, head } = fixture;
 gh.inline.push({ id: 501, body: "Falta cubrir el valor 3", commit_id: head, path: "value.cjs", line: 1 }, { id: 502, body: "Renombrar value", commit_id: head, path: "value.cjs", line: 1 });
 await f.command("adopt"); await f.command("review");
 const ids = roundFindingIds(await f.state()), [fix = "", keep = ""] = ids;
 const step = (await f.state()).steps.at(-1); assert.ok(step);
 await f.action({ action: "step", id: step.id });
 await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 3);\n');
 await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: step.id });
 await f.write("value.cjs", "module.exports = 3;\n");
 await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: step.id });
 await f.invoke("omi_workflow_commit", { stepId: step.id, message: "fix: cubrir el valor 3", paths: ["value.cjs", "test.cjs"] });
 await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
 const newHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.checkout.root, encoding: "utf8" }).trim();
 await f.action({ action: "verified", findings: [{ id: fix, disposition: "corrected" }, { id: keep, disposition: "refuted", reason: "Renombrar no es parte del issue" }] });
 const s = enabled(await f.state());
 assert.equal(f.remote.pushed.get(f.checkout.branch), newHead, "el commit se publicó");
 assert.deepEqual(ids.map(id => s.ledger.find(x => x.id === id)?.dispositions.at(-1)?.status), ["corrected", "human-required"], "sólo el declarado queda corregido; el refutado sin severidad espera a una persona");
 const note = refutedNotes(fixture)[0] ?? "";
 assert.ok(note.includes(keep) || note.includes(escape(keep)), "nombra el refutado"); assert.ok(!note.includes(`${fix}\``), "no nombra el corregido");
 assert.match(note, /Renombrar no es parte del issue/);
});
