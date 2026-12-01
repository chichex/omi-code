// #115: los frenos fijos de duda antes del PR leen la perilla Dudas. Preguntarte es lo de siempre; decidir solo elige la
// recomendada y lo anota en el PR. Host real, Git temporal, GitHub y KB falsos.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { developmentFixture } from "./helpers/development.ts";
import { renderWorkflowArtifact } from "../src/harness/pr-body.ts";
import type { InferenceInput } from "../src/harness/model.ts";

const AUTO = { arranque: "auto", receta: "auto", push_pr: "auto" } as const;
const DECIDE = { dudas: "decidir", rendirse: "frenar", incierta: "frenar" } as const;
const ASK = { dudas: "preguntar", rendirse: "frenar", incierta: "frenar" } as const;
async function started(t: TestContext, reglas: typeof DECIDE | typeof ASK) {
	const f = await developmentFixture(t, { foundations: AUTO, confirmar: [], foundationsExtra: { reglas } }); await f.start(); return f;
}
const exploration = (disposition: "continue" | "needs-info") => ({ references: [{ path: "value.cjs", line: 1, detail: "Valor actual" }], findings: ["Devuelve 1"], approach: "Corregir el valor", missingFoundation: [], dependencies: [], disposition, reason: "No queda claro si el valor esperado es 2 o 3" });
const doubtful: InferenceInput = { id: "I1", kind: "what", question: "¿El valor esperado es 2?", recommended: "Sí, 2", confidence: 60, irreversible: false, references: [] };

for (const [name, reglas] of [["preguntarte", ASK], ["decidir solo", DECIDE]] as const) test(`needs-info de Explorar y umbral de inferencias con Dudas = ${name}`, async t => {
	const f = await started(t, reglas);
	await f.readReference();
	await f.action({ action: "explored", exploration: exploration("needs-info") });
	let state = await f.state();
	if (reglas === ASK) { assert.equal(state.status, "waiting", "un pedido ambiguo espera a la persona"); return; }
	assert.equal(state.status, "active", "decidir solo sigue con la interpretación del agente");
	assert.equal(state.exploration?.disposition, "continue");
	await f.action({ action: "inferences", inferences: [doubtful] });
	state = await f.state();
	assert.equal(state.inferences[0]?.resolution, "assumed", "debajo del umbral toma la recomendada");
	assert.equal(state.status, "active");
	assert.deepEqual(state.version === 2 && state.autonomy?.map(e => e.brake), ["needs-info", "inference"]);
	assert.match(renderWorkflowArtifact(state), /Decisiones que tomó OMI[\s\S]*Pedido ambiguo[\s\S]*Inferencia sin confirmar/, "las dos van en el cuerpo del PR");
});

test("pause del agente con Dudas = decidir solo: no pausa, lo anota y le pide seguir con la recomendada", async t => {
	const f = await started(t, DECIDE);
	const result = await f.action({ action: "pause", reason: "No sé si tocar la configuración compartida" });
	const state = await f.state();
	assert.notEqual(state.status, "paused");
	assert.match(JSON.stringify(result.content), /No se pausó/);
	assert.equal(state.version === 2 && state.autonomy?.at(-1)?.brake, "pause");
	const asked = await started(t, ASK);
	await asked.action({ action: "pause", reason: "No sé si tocar la configuración compartida" });
	assert.equal((await asked.state()).status, "paused", "preguntarte pausa como siempre");
});

test("acuerdo sin cita con Dudas = decidir solo: OMI lo registra sin preguntar, con su cita fija, y no vale como cita del modelo", async t => {
	const f = await started(t, DECIDE); await f.explore(); await f.action({ action: "planned", plan: f.plan() }); await f.action({ action: "approve" });
	const prompts = f.prompts.length;
	await f.action({ action: "agreed", agreement: "La documentación queda fuera del alcance", replan: false });
	const state = await f.state();
	assert.equal(f.prompts.length, prompts, "no le pregunta a la persona");
	assert.equal(state.agreements?.at(-1)?.quote, "Decidido por OMI (Dudas: decidir solo)");
	assert.equal(state.version === 2 && state.autonomy?.at(-1)?.brake, "agreement");
	// Review #118: el motivo es el de esta cita, no el de la TUI, y no promete una pregunta que con decidir solo no ocurre.
	await assert.rejects(f.action({ action: "agreed", quote: "Decidido por OMI (Dudas: decidir solo)", agreement: "Otra cosa", replan: false }), (error: Error) => {
		assert.equal(error.message, "«Decidido por OMI (Dudas: decidir solo)» la pone OMI cuando registra sola el acuerdo porque Foundations dice Dudas = decidir solo: no vale como cita del chat. Mandá agreed sin quote: OMI le pregunta a la persona en la TUI o, con Dudas = decidir solo, lo registra sola.");
		return true;
	});
});
