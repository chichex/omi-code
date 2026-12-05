import assert from "node:assert/strict";
import { test } from "node:test";
import { developmentFixture } from "./helpers/development.ts";
import { ASK_ALL } from "./helpers/foundations.ts";

const WRITERS = ["edit", "write"] as const;
const blocked = (name: string, step: string) => ({ block: true, reason: `Harness: ${name} necesita un C activo. Llamá omi_workflow con action step e id ${step} y repetí la llamada: no es un error ni una decisión de la persona.` });

test("development_flow entre pasos: edit y write siguen listadas, la llamada se bloquea y dice qué C activar", async (t) => {
	const f = await developmentFixture(t, { foundations: ASK_ALL });
	const listed = () => WRITERS.filter((name) => f.activeTools().includes(name));
	const call = (name: string) => f.emit("tool_call", { toolName: name, input: { path: "value.cjs", content: "bad", edits: [] } });
	await f.start();
	assert.deepEqual(listed(), [], "Explorar no las lista");
	await f.explore();
	await f.action({ action: "planned", plan: f.plan("large", true) });
	await f.action({ action: "specified", spec: { why: "Los dos valores son incorrectos", steps: [{ id: "C1", title: "Primer valor", cases: ["D1"] }, { id: "C2", title: "Segundo valor", cases: ["D2"] }], playbook: ["Ejecutar ambos casos y comprobar 2"] } });
	assert.deepEqual(listed(), [], "Aprobar receta no las lista");
	await f.action({ action: "approve" });
	assert.equal((await f.state()).phase, "implement");

	// Receta aprobada y ningún C activo: quedan a la vista y la llamada dice qué hacer.
	assert.deepEqual(listed(), [...WRITERS]);
	for (const name of WRITERS) assert.deepEqual(await call(name), blocked(name, "C1"));
	const loadout = [...f.activeTools()];
	assert.ok(loadout.includes("subagent"), "subagent sigue en el listado");

	const runStep = async (id: string, testPath: string, valuePath: string) => {
		const command = `node ${testPath}`;
		await f.action({ action: "step", id });
		assert.deepEqual(f.activeTools(), loadout, `activar ${id} no cambia el listado`);
		await f.write(testPath, `require("node:assert/strict").equal(require("./${valuePath}"), 2);\n`);
		await f.invoke("omi_workflow_check", { kind: "red", command, stepId: id });
		await f.write(valuePath, "module.exports = 2;\n");
		await f.invoke("omi_workflow_check", { kind: "green", command, stepId: id });
		await f.invoke("omi_workflow_commit", { stepId: id, paths: [testPath, valuePath], message: `fix: paso ${id}` });
	};

	await runStep("C1", "test.cjs", "value.cjs");
	// Entre el commit de C1 y el step de C2: el mismo listado, sin edición posible.
	assert.deepEqual(f.activeTools(), loadout, "commitear C1 no cambia el listado");
	for (const name of WRITERS) assert.deepEqual(await call(name), blocked(name, "C2"));
	await runStep("C2", "other-test.cjs", "other.cjs");

	assert.equal((await f.state()).phase, "verify");
	assert.deepEqual(listed(), [], "Verificar no las lista: sin C por hacer no hay nada que editar");
	assert.deepEqual(await call("write"), { block: true, reason: "Harness: write no está habilitada en esta etapa. Usá omi_workflow y omi_workflow_check; no eludas la receta, evidencia ni permisos." });
});
