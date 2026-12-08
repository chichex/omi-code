// /omi-work extra-round con Git real: sólo una persona, en la TUI y con motivo, suma una vuelta con 0 retry.
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { updateWorkflow } from "../src/harness/store.ts";
import { developmentFixture } from "./helpers/development.ts";
import { KEYS, typed } from "./helpers/questions.ts";

const KICKOFF = /Continuá el harness de desarrollo activo/;
/** Como #99: la vuelta 3 de 3 (0 retry), pausada. */
async function lastRound(t: TestContext) {
	const f = await developmentFixture(t); await f.start(); await f.explore();
	await f.action({ action: "planned", plan: f.plan() }); await f.action({ action: "approve" });
	await f.action({ action: "step", id: "C1" });
	await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 2);\n'); await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: "C1" });
	await f.write("value.cjs", "module.exports = 2;\n");
	await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: "C1" });
	await f.invoke("omi_workflow_commit", { stepId: "C1", paths: ["test.cjs", "value.cjs"], message: "fix: devolver 2" });
	await f.action({ action: "pause", reason: "La última vuelta no alcanza" });
	const s = await f.state();
	await updateWorkflow(s.checkout, s.source.number, s.revision, (saved) => ({ ...saved!, revision: saved!.revision + 1, round: 3 }));
	f.messages.length = 0;
	f.uiControl.questions = () => ["2", KEYS.enter, ...typed(f.remote.answer), KEYS.enter];
	return f;
}

test("development_extra_round la persona suma una vuelta desde la TUI con motivo y un trabajo pausado no se relanza", async (t) => {
	const f = await lastRound(t);
	f.remote.answer = "Falta cerrar el destino del proveedor";
	await f.command("extra-round");
	assert.equal(f.prompts.at(-1), "Sumar una vuelta", JSON.stringify(f.messages));
	assert.match(f.confirmationDetails.at(-1)!, /Vuelta 3 de 3 → de 4: suma 1 retry\. No borra evidencia, pasos ni aprobación; no acepta riesgos ni corrige nada\. Tope: 10 vueltas\./);
	const state = await f.state();
	assert.equal(state.maxRounds, 4); assert.equal(state.round, 3); assert.equal(state.status, "paused");
	assert.match(f.asked.at(-1)![0]!, /Cancelar/);
	assert.match(f.asked.at(-1)![0]!, /Escribir otra respuesta/);
	assert.ok(state.history.some((h) => h.activity === "round_added: Falta cerrar el destino del proveedor"));
	assert.ok(f.messages.some((m) => /Vuelta sumada: vuelta 3 de 4, queda 1 retry\. Seguí con \/omi-work resume\./.test(m)), JSON.stringify(f.messages));
	assert.ok(!f.messages.some((m) => KICKOFF.test(m)), "un trabajo pausado no se relanza");
});

test("development_extra_round sin TUI interactiva, con No o sin motivo no se suma nada", async (t) => {
	const f = await lastRound(t);
	for (const mode of [{ mode: "rpc", hasUI: true }, { mode: "print", hasUI: false }]) {
		Object.assign(f.context, mode); f.messages.length = 0;
		await f.command("extra-round");
		assert.ok(f.messages.some((m) => /Sumar una vuelta: requiere la TUI interactiva de OMI; lo decide una persona, no el agente ni un cliente RPC/.test(m)), JSON.stringify(f.messages));
	}
	Object.assign(f.context, { mode: "tui", hasUI: true });
	f.remote.confirmations = false; await f.command("extra-round");
	assert.equal(f.prompts.at(-1), "Sumar una vuelta");
	f.remote.confirmations = true; f.remote.answer = "   "; await f.command("extra-round");
	f.remote.answer = "x".repeat(2001); f.messages.length = 0; await f.command("extra-round");
	assert.match(f.asked.at(-1)!.join("\n"), /demasiado largo/, "la validación se muestra inline y no aplica el motivo");
	assert.equal((await f.state()).maxRounds, 3);
});

// Review del incidente (2026-11-26, rules-readme-human-exits): el README listaba los controles de /omi-work sin las dos
// salidas humanas que destraban un trabajo frenado.
// #133: el README ya no describe /omi-work (el harness está apagado); su documento sí, hasta la Fase 8.
test("development_extra_round la documentación del harness nombra las dos salidas humanas de /omi-work y que sólo las usa una persona en la TUI", async () => {
	const doc = await readFile(new URL("../docs/development-harness.md", import.meta.url), "utf8");
	for (const command of ["accept-risk", "extra-round"]) {
		const row = doc.split("\n").find((line) => line.startsWith(`| \`/omi-work ${command}\``)) ?? "";
		assert.match(row, /Sólo una persona, en la TUI/, `${command} en los controles`);
	}
});
