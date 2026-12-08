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

// #133: el harness está apagado. El README sólo dice eso; el contrato queda en su documento hasta la Fase 8.
test("begin_contract: el contrato describe orden, parámetros KB y límites de la estimación, y el README dice que el harness está apagado y lo reemplaza OMI Flow", async () => {
	const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
	assert.match(readme, /### OMI Flow/); assert.match(readme, /El harness de desarrollo anterior sigue apagado/); assert.doesNotMatch(readme, /omi_work_begin/);
	for (const path of ["docs/development-harness.md"]) {
		const text = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
		assert.match(text, /antes de crear/i, path); assert.match(text, /omi-development-triage/, path);
		assert.match(text, /reglas y permisos/, path);
		assert.doesNotMatch(text, /Con el sí crea el issue, lo clasifica|el sí antes de crear el issue y de clasificar/, path);
		assert.match(text, /dudas del triage no (frenan|deciden)/i, path); assert.match(text, /pregunta en la TUI/, path);
	}
});
