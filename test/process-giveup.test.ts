// #115: el blocker de seguridad con las vueltas agotadas antes del PR lee Al rendirse. Git real, modelo falso.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { updateWorkflow } from "../src/harness/store.ts";
import { developmentFixture } from "./helpers/development.ts";

type Rendirse = "frenar" | "seguir" | "seguir_salvo_security";
async function exhausted(t: TestContext, rendirse: Rendirse) {
	const f = await developmentFixture(t, { foundations: { arranque: "auto", receta: "auto", push_pr: "auto" }, confirmar: [], foundationsExtra: { reglas: { dudas: "preguntar", rendirse, incierta: "frenar" } } });
	await f.start(); await f.explore();
	await f.action({ action: "planned", plan: { ...f.plan(), lenses: ["security"] } }); await f.action({ action: "approve" });
	await f.action({ action: "step", id: "C1" });
	await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 2);\n'); await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: "C1" });
	await f.write("value.cjs", "module.exports = 2;\n");
	await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: "C1" });
	await f.invoke("omi_workflow_commit", { stepId: "C1", paths: ["test.cjs", "value.cjs"], message: "fix: devolver 2" });
	await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
	f.modelControl.reply = () => JSON.stringify({ verdict: "fail", findings: ["value.cjs:1 · expone un secreto"] });
	await f.invoke("omi_workflow_lens", { lens: "security" });
	// Sin vueltas: el próximo retry agota.
	const s = await f.state(); await updateWorkflow(s.checkout, s.source.number, s.revision, (saved) => ({ ...saved!, round: saved!.maxRounds, revision: saved!.revision + 1 }));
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
	await f.action({ action: "verified" });
	assert.equal((await f.state()).phase, "pr", "Verificar pasa con el riesgo aceptado");
});
for (const rendirse of ["frenar", "seguir_salvo_security"] as const) test(`vueltas agotadas con un blocker de seguridad y Al rendirse = ${rendirse}: espera a una persona`, async t => {
	const f = await exhausted(t, rendirse);
	const state = await f.state();
	assert.equal(state.status, "waiting");
	assert.equal(state.version === 2 && (state.acceptedRisks ?? []).length, 0);
});
