import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { beginFixture } from "./helpers/development-begin.ts";

test("begin_contract: tool explica clasificación previa, salida chat y ausencia de permisos implícitos", async (t) => {
	const f = await beginFixture(t); const tool = f.current().tools.get("omi_work_begin")!;
	assert.match(tool.description, /antes de crear/i); assert.match(tool.description, /chat/i);
	assert.match(tool.promptGuidelines!.join("\n"), /clasific/i);
	assert.match(tool.description, /no autoriza|no concede/i);
	// Pedido del dueño (2026-11-28): lo que falta para decidir se le pregunta a la persona, no vuelve para que el agente adivine.
	for (const text of [tool.description, tool.promptGuidelines!.join("\n")]) {
		assert.match(text, /le pregunta a la persona en la TUI/); assert.doesNotMatch(text, /cambio simple o preguntas/);
	}
	await f.invoke("omi_work_begin", { title: "Pedido", body: "Pedido completo", reason: "Evaluar" });
	await f.emit("agent_settled", { aborted: true });
});

test("begin_contract: README y contrato describen orden, parámetros KB y límites de la estimación", async () => {
	for (const path of ["README.md", "docs/development-harness.md"]) {
		const text = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
		assert.match(text, /antes de crear/i, path); assert.match(text, /omi-development-triage/, path);
		assert.match(text, /reglas y permisos/, path);
		assert.doesNotMatch(text, /Con el sí crea el issue, lo clasifica|el sí antes de crear el issue y de clasificar/, path);
		assert.match(text, /dudas del triage no (frenan|deciden)/i, path); assert.match(text, /pregunta en la TUI/, path);
	}
	const agents = await readFile(new URL("../AGENTS.md", import.meta.url), "utf8");
	assert.match(agents, /clasifica.*antes de crear/i);
	assert.match(agents, /dudas del triage no deciden/i); assert.match(agents, /Pedido del dueño \(2026-11-28\)/);
});
