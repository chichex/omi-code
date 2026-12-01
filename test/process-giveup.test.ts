// #115: el blocker de seguridad con las vueltas agotadas antes del PR lee Al rendirse. Git real, modelo falso.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { updateWorkflow } from "../src/harness/store.ts";
import { execFileSync } from "node:child_process";
import { developmentFixture } from "./helpers/development.ts";
import { renderWorkflowArtifact } from "../src/harness/pr-body.ts";

type Rendirse = "frenar" | "seguir" | "seguir_salvo_security";
async function exhausted(t: TestContext, rendirse: Rendirse, red = false, security = !red) {
	const f = await developmentFixture(t, { foundations: { arranque: "auto", receta: "auto", push_pr: "auto" }, confirmar: [], foundationsExtra: { reglas: { dudas: "preguntar", rendirse, incierta: "frenar" } } });
	await f.start(); await f.explore();
	await f.action({ action: "planned", plan: { ...f.plan(), lenses: ["security"] } }); await f.action({ action: "approve" });
	await f.action({ action: "step", id: "C1" });
	await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 2);\n'); await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: "C1" });
	await f.write("value.cjs", "module.exports = 2;\n");
	await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: "C1" });
	await f.invoke("omi_workflow_commit", { stepId: "C1", paths: ["test.cjs", "value.cjs"], message: "fix: devolver 2" });
	// Un rojo del D: el archivo cambia después del commit del paso y se commitea, así la verificación falla sobre ese contenido.
	if (red) { await f.write("value.cjs", "module.exports = 3;\n"); execFileSync("git", ["commit", "-qam", "fix: valor"], { cwd: f.checkout.root }); }
	await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
	f.modelControl.reply = () => JSON.stringify(security ? { verdict: "fail", findings: ["value.cjs:1 · expone un secreto"] } : { verdict: "pass", findings: [] });
	await f.invoke("omi_workflow_lens", { lens: "security" });
	// Sin vueltas: el próximo retry agota.
	const s = await f.state(); await updateWorkflow(s.checkout, s.source.number, s.revision, (saved) => ({ ...saved!, round: saved!.maxRounds, revision: saved!.revision + 1,
		// Con un rojo, las correcciones livianas de la vuelta ya se usaron: lo que queda es retry.
		...(red ? { amends: [1, 2].map(n => ({ from: `contenido-${n}`, reason: "Corrección previa", at: "2026-12-01T00:00:00Z" })) } : {}) }));
	await f.command("resume").catch(() => undefined);
	await f.action({ action: "retry", reason: "Sigue el blocker de seguridad" });
	return f;
}
test("vueltas agotadas con un blocker de seguridad y Al rendirse = seguir: acepta el riesgo, lo anota y deja publicar", async t => {
	const f = await exhausted(t, "seguir");
	const state = await f.state();
	assert.equal(state.status, "active", "ya no espera a una persona");
	assert.equal(state.version === 2 && state.acceptedRisks?.length, 1);
	assert.equal(state.version === 2 && state.autonomy?.at(-1)?.brake, "security-blocker");
	const body = renderWorkflowArtifact(state);
	assert.match(body, /## Riesgos aceptados por OMI/); assert.doesNotMatch(body, /aceptados por una persona|aceptado por una persona/, "nunca dice «una persona» si aceptó OMI");
	await f.action({ action: "verified" });
	assert.equal((await f.state()).phase, "pr", "Verificar pasa con el riesgo aceptado");
});
test("vueltas agotadas con un D en rojo y Al rendirse = seguir: acepta el rojo, lo anota y Verificar pasa", async t => {
	const f = await exhausted(t, "seguir", true);
	const state = await f.state();
	assert.equal(state.status, "active");
	assert.deepEqual(state.version === 2 && state.acceptedFailures?.[0]?.commands, ["node test.cjs"]);
	assert.match(renderWorkflowArtifact(state), /## Rojos aceptados por OMI/);
	await f.action({ action: "verified" });
	assert.equal((await f.state()).phase, "pr");
});
test("vueltas agotadas con un D en rojo y un blocker de seguridad, salvo security: acepta el rojo pero frena por el blocker", async t => {
	const f = await exhausted(t, "seguir_salvo_security", true, true);
	const state = await f.state();
	assert.equal(state.status, "waiting");
	assert.equal(state.version === 2 && state.acceptedFailures?.length, 1);
	assert.equal(state.version === 2 && (state.acceptedRisks ?? []).length, 0);
});
for (const rendirse of ["frenar", "seguir_salvo_security"] as const) test(`vueltas agotadas con un blocker de seguridad y Al rendirse = ${rendirse}: espera a una persona`, async t => {
	const f = await exhausted(t, rendirse);
	const state = await f.state();
	assert.equal(state.status, "waiting");
	assert.equal(state.version === 2 && (state.acceptedRisks ?? []).length, 0);
});
