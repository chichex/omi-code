// /omi-foundations configura el proceso y sólo Guardar escribe. Git temporal, KB en memoria o MCP HTTP falso, nunca KB real.
// Arrancar el harness sin Foundations lo ofrece una vez (Configurar ahora o Más adelante); Esc no escribe nada.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DEFAULT_POLICY, foundationsHash, parseFoundations, renderFoundationsBlock, STRICT_POLICY, type FoundationsBlock } from "../src/harness/foundations.ts";
import { foundationsDir, readTrust, trustPath } from "../src/harness/foundations-trust.ts";
import { commitFoundationsSave, FoundationsSaveError, prepareFoundationsSave } from "../src/tui/development-foundations-save.ts";
import { createKbClient } from "../src/tui/kb-client.ts";
import { developmentFixture } from "./helpers/development.ts";
import { memoryKb, mockKb, type MemoryKb } from "./helpers/mock-kb.ts";
import { tempDir } from "./helpers/io.ts";
import { KEYS, typed } from "./helpers/questions.ts";
import { changeFirstRule, inDetail, isPath, isSummary, keepAndSave } from "./helpers/foundations-guide.ts";
import { optionKey } from "./helpers/process-flow.ts";

process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(tmpdir(), "omi-kb-agent-"));
const HUMAN = '# Perillas de repo\n\nTono: formal.\n\n```json\n{ "otra": "perilla" }\n```\n';
const REPO = "test/repo";
const block = (confirmar: string[] = []): FoundationsBlock => ({ version: 2, repo: REPO, confirmar, politica: { ...STRICT_POLICY } });
/** Sin v2 vigente el borrador parte de lo que vale: el default, todo auto. */
const fresh = (confirmar: string[] = []): FoundationsBlock => ({ version: 2, repo: REPO, confirmar, politica: { ...DEFAULT_POLICY } });
const saves = (kb: { calls: { tool: string }[] }) => kb.calls.filter((call) => call.tool === "guardar").length;
const key = (kb: { url: string }) => ({ kbUrl: kb.url, product: "repo", repo: REPO });
const first = (f: { foundationsScreens: string[][] }) => f.foundationsScreens.map((screens) => screens[0] ?? "");
async function fixture(t: TestContext, body: string | null = HUMAN, products = ["repo"]) {
	const kb = memoryKb({ products }); if (body !== null) kb.perillas("repo", body);
	return Object.assign(await developmentFixture(t, { kb }), { kb });
}
/** Comandos → Cambiar reglas y agrega cada regla (las teclas al escribirla). */
function ruleKeys(...input: string[][]): (screen: string) => readonly string[] {
	let next = 0;
	return (screen) => {
		if (/¿Qué comandos te piden confirmación/.test(screen)) return [optionKey(screen, /^Cambiar reglas/)];
		if (/¿Qué regla querés agregar\?/.test(screen)) return [optionKey(screen, /^Escribir otra respuesta/), ...input[next++]!, KEYS.enter];
		if (/¿Qué cambiás en las reglas\?/.test(screen)) return [optionKey(screen, next < input.length ? /^Agregar regla/ : /^Listo/)];
		return [KEYS.esc];
	};
}
/** En detalle, agrega las reglas; el resto se mantiene y Guardar. */
const addRules = (...input: string[][]) => inDetail({ Comandos: ruleKeys(...input) });

// Cambio de requisito del dueño (2026-11-23): lo que falta configurar se detecta solo y se ofrece al arrancar.
test("foundations_setup: arrancar el harness sin Foundations lo ofrece; Esc no escribe y Más adelante posterga esa revisión", async (t) => {
	for (const body of [HUMAN, null]) {
		const f = await fixture(t, body); f.uiControl.questions = () => [KEYS.esc]; await f.start();
		assert.equal(f.asked.length, 1, "una sola oferta: Esc la cierra"); const offer = f.asked[0]![0]!.replace(/\s+/g, " ");
		assert.match(offer, /Configurar OMI en test\/repo/); assert.match(offer, /Configurar ahora/); assert.match(offer, /Más adelante/); assert.match(offer, /Sin Foundations para test\/repo/);
		assert.equal(f.selects.length, 0); assert.deepEqual(f.prompts, []); assert.equal(f.foundationsScreens.length, 0); assert.equal(saves(f.kb), 0);
		assert.equal(await readTrust(foundationsDir(f.home), key(f.kb)), undefined, "Esc no deja nada en el registro local");
		assert.equal((await f.state()).phase, "explore", "el harness sigue igual");
		const later = await fixture(t, body); later.uiControl.questions = (screen) => /Configurar OMI en/.test(screen) ? ["2"] : [KEYS.esc]; await later.start();
		assert.equal(later.foundationsScreens.length, 0, "Más adelante no abre /omi-foundations"); assert.equal(saves(later.kb), 0);
		const stored = await readTrust(foundationsDir(later.home), key(later.kb));
		assert.equal(stored?.accepted, null, "postergar no acepta nada"); assert.equal(stored?.deferred?.revision, "foundations:missing");
	}
});
test("foundations_setup: «Configurar ahora» abre /omi-foundations y sólo Guardar escribe", async (t) => {
	const f = await fixture(t); f.uiControl.questions = (screen) => /Configurar OMI en/.test(screen) ? ["1"] : [KEYS.esc];
	f.uiControl.foundations = addRules(typed("git push *")); await f.start();
	assert.ok(isPath(first(f)[0] ?? ""), "la oferta abre el camino de /omi-foundations"); assert.equal(saves(f.kb), 1);
	const parsed = parseFoundations(f.kb.documents.at(-1)!.cuerpo, REPO); assert.ok(parsed.status === "valid"); assert.deepEqual(parsed.block, fresh(["git push *"]));
});
test("foundations_setup: /omi-foundations abre directo y sólo Guardar persiste y acepta, preservando las perillas", async (t) => {
	const f = await fixture(t); const answer = addRules(typed("git push *"));
	f.uiControl.foundations = (screen) => { assert.equal(saves(f.kb), 0, "las preguntas y el resumen no guardan"); return answer(screen); };
	await f.start(); const offered = f.asked.length; await f.run("omi-foundations");
	assert.equal(f.asked.length, offered, "abrir no pasa por la oferta"); assert.equal(f.editors.length, 0);
	assert.match(first(f)[0] ?? "", /Foundations · test\/repo/);
	assert.match(first(f).find(isSummary) ?? "", /Comandos · reglas: ninguna → git push \*/); assert.equal(saves(f.kb), 1);
	const saved = f.kb.documents.at(-1)!; assert.ok(saved.cuerpo.startsWith(HUMAN));
	const parsed = parseFoundations(saved.cuerpo, REPO); assert.ok(parsed.status === "valid"); assert.deepEqual(parsed.block, fresh(["git push *"]));
	assert.equal((await readTrust(foundationsDir(f.home), key(f.kb)))?.accepted?.docId, saved.id);
	await f.invoke("omi_workflow_check", { kind: "reproduction", command: "node test.cjs" }); assert.ok(!f.prompts.includes("Autorizar comando del proyecto"));
});
test("foundations_setup: sin perillas crea el documento sólo al Guardar y advierte la lista vacía", async (t) => {
	const f = await fixture(t, null); f.uiControl.foundations = keepAndSave; await f.start(); await f.run("omi-foundations");
	assert.equal(saves(f.kb), 1); assert.ok(f.kb.documents.at(-1)!.cuerpo.startsWith("# Perillas de repo\n\n## Foundations de omi"));
	const summary = (first(f).find(isSummary) ?? "").replace(/\s+/g, " ");
	assert.match(summary, /Foundations · se crea en la KB con estos valores/); assert.match(summary, /ningún comando del proyecto pide confirmación/);
});
test("foundations_setup: una regla inválida conserva el texto para corregirlo, no lo recorta", async (t) => {
	const f = await fixture(t);
	f.uiControl.foundations = addRules(typed("git push *"), [...typed(" npm test"), KEYS.enter, "\x01", "\x1b[3~"]);
	await f.start(); await f.run("omi-foundations");
	assert.ok(f.foundationsScreens.flat().some((screen) => /espacios al borde/.test(screen) && / npm test/.test(screen))); assert.equal(saves(f.kb), 1);
	const parsed = parseFoundations(f.kb.documents.at(-1)!.cuerpo, REPO); assert.ok(parsed.status === "valid"); assert.deepEqual(parsed.block.confirmar, ["git push *", "npm test"]);
});
test("foundations_setup: Esc en el camino, en un bloque o en el resumen, y «No guardar», no escriben nada", async (t) => {
	for (const [name, keys] of [
		["camino", () => [KEYS.esc]], ["puerta", (screen: string) => isPath(screen) ? ["1"] : [KEYS.esc]],
		["bloque", inDetail({ Comandos: () => [KEYS.esc] })], ["resumen", inDetail({ Comandos: ruleKeys(typed("x *")) }, () => [KEYS.esc])],
		["no guardar", inDetail({}, () => ["3"])],
	] as [string, (screen: string) => readonly string[]][]) {
		const f = await fixture(t, null); f.uiControl.foundations = keys;
		await f.start(); await f.run("omi-foundations");
		assert.equal(saves(f.kb), 0, name); assert.equal(await readTrust(foundationsDir(f.home), key(f.kb)), undefined, name);
		assert.match(f.messages.at(-1) ?? "", /no se guardó nada|No se guardó nada/, name);
	}
});
test("foundations_setup: abre con los valores vigentes, sin aceptar ni guardar al abrir", async (t) => {
	const current = block(["git push *"]); const f = await fixture(t, `${HUMAN}\n${renderFoundationsBlock(current)}`); await f.start();
	const accepted = await readTrust(foundationsDir(f.home), key(f.kb));
	const cancelAtRules = (rule: string) => { const edit = changeFirstRule(rule); return (screen: string) => / · Reglas /.test(screen.split("\n")[0] ?? "") ? [KEYS.esc] : edit(screen); };
	f.uiControl.foundations = cancelAtRules("x"); await f.run("omi-foundations");
	assert.equal(saves(f.kb), 0); assert.deepEqual(await readTrust(foundationsDir(f.home), key(f.kb)), accepted);
	assert.ok(first(f).some((screen) => /Autonomía · hoy: con tu sí: Arranque, Receta, Push y PR draft/.test(screen.replace(/\s+/g, " "))));
	assert.match(first(f).at(-1) ?? "", /git push \*/);
	f.uiControl.foundations = changeFirstRule("npm publish"); await f.run("omi-foundations");
	f.uiControl.foundations = cancelAtRules("x"); await f.run("omi-foundations");
	assert.match(first(f).at(-1) ?? "", /npm publish/); assert.doesNotMatch(first(f).at(-1) ?? "", /git push \*/); assert.equal(saves(f.kb), 1);
});
// Review de #93: sin bloque en la KB, el borrador parte de lo aceptado en esta máquina. Lo tiene que decir, y no puede salir «sin cambios».
test("foundations_setup: sin bloque en la KB parte de lo aceptado en esta máquina, lo avisa y Guardar lo crea", async (t) => {
	const accepted = block(["git push *"]); const f = await fixture(t, `${HUMAN}\n${renderFoundationsBlock(accepted)}`); await f.start();
	assert.equal((await readTrust(foundationsDir(f.home), key(f.kb)))?.accepted?.blockHash, foundationsHash(accepted));
	f.kb.perillas("repo", HUMAN);
	f.uiControl.foundations = keepAndSave; await f.run("omi-foundations");
	const path = (first(f)[0] ?? "").replace(/\s+/g, " "), summary = (first(f).find(isSummary) ?? "").replace(/\s+/g, " ");
	assert.match(path, /Al guardar: Foundations · lo aceptado en esta máquina se guarda en la KB/);
	assert.ok(first(f).some((screen) => /con tu sí: Arranque/.test(screen.replace(/\s+/g, " "))), "parte de las políticas aceptadas");
	assert.match(summary, /lo aceptado en esta máquina se guarda en la KB/, "el resumen no parece «sin cambios»");
	assert.equal(saves(f.kb), 1);
	const parsed = parseFoundations(f.kb.documents.at(-1)!.cuerpo, REPO); assert.ok(parsed.status === "valid"); assert.deepEqual(parsed.block, accepted);
	// Con el bloque de vuelta en la KB, mantener todo sale «Sin cambios», sin resumen.
	const shown = f.foundationsScreens.length;
	f.uiControl.foundations = keepAndSave; await f.run("omi-foundations");
	assert.ok(!f.foundationsScreens.slice(shown).some((screens) => isSummary(screens[0] ?? ""))); assert.match(f.messages.at(-1) ?? "", /Sin cambios/); assert.equal(saves(f.kb), 1);
});
test("foundations_setup: abrir antes de tener trabajo no crea issue ni worktree ni reanuda el modelo", async (t) => {
	const f = await fixture(t); const messages = f.messages.length; f.uiControl.foundations = () => [KEYS.esc]; await f.run("omi-foundations");
	await assert.rejects(f.state(), /Falta estado/); assert.equal(saves(f.kb), 0); assert.ok(!f.messages.slice(messages).some((message) => /Continuá el harness/.test(message)), "no reanuda el modelo"); assert.ok(!f.calls.some((call) => call.command === "gh"));
});
test("foundations_setup: un bloque del formato anterior no vale y sólo Guardar lo reemplaza, sin heredar comandos ni auto", async (t) => {
	const legacy = { version: 1, repo: REPO, comandos: ["NO-HEREDAR"], politica: { ...STRICT_POLICY, arranque: "auto", receta: "auto", fuera_de_catalogo: "auto", push_pr: "auto" } };
	const original = `${HUMAN}\n\`\`\`omi-foundations\n${JSON.stringify(legacy)}\n\`\`\`\nFin.\n`;
	const f = await fixture(t, original); await f.start(); assert.ok(!f.prompts.includes("Aceptar Foundations")); assert.equal(saves(f.kb), 0);
	f.uiControl.foundations = keepAndSave; await f.run("omi-foundations"); assert.equal(saves(f.kb), 1);
	assert.doesNotMatch(f.foundationsScreens.flat().join("\n"), /NO-HEREDAR|\bv[12]\b|obsolet/); const saved = f.kb.documents.at(-1)!;
	assert.ok(saved.cuerpo.startsWith(HUMAN)); assert.ok(saved.cuerpo.endsWith("\nFin.\n"));
	const parsed = parseFoundations(saved.cuerpo, REPO); assert.ok(parsed.status === "valid"); assert.deepEqual(parsed.block, fresh(), "no se hereda: parte del default vigente"); assert.deepEqual((await f.state()).grants ?? [], []);
});
test("foundations_setup: un cambio en la KB mientras se edita bloquea Guardar sobre la revisión ajena", async (t) => {
	const f = await fixture(t, renderFoundationsBlock(block(["git push *"]))); await f.start();
	f.uiControl.foundations = changeFirstRule("npm test", () => { f.kb.perillas("repo", renderFoundationsBlock(block(["npm publish"]))); return ["1"]; });
	await f.run("omi-foundations");
	assert.equal(saves(f.kb), 0); assert.ok(f.messages.some((message) => /cambió en la KB mientras la editabas/.test(message)));
	assert.equal((await readTrust(foundationsDir(f.home), key(f.kb)))?.accepted?.blockHash, foundationsHash(block(["git push *"])));
});
test("foundations_setup: en RPC no abre; sin acceso al producto sólo abre los modelos de esta máquina y no escribe la KB", async (t) => {
	const rpc = await fixture(t); Reflect.set(rpc.context, "mode", "rpc"); await rpc.start(); await rpc.run("omi-foundations");
	assert.equal(rpc.asked.length, 0); assert.equal(rpc.foundationsScreens.length, 0); assert.equal(saves(rpc.kb), 0); assert.match(rpc.messages.at(-1) ?? "", /TUI interactiva/);
	const foreign = await fixture(t, HUMAN, ["otro"]); foreign.uiControl.foundations = keepAndSave; await foreign.start(); await foreign.run("omi-foundations");
	assert.equal(foreign.asked.length, 0); assert.equal(saves(foreign.kb), 0);
	assert.ok(foreign.messages.some((message) => /Sin KB \(la KB no tiene el producto repo/.test(message)));
	assert.deepEqual(first(foreign).map((screen) => / · (\d\/7 \S+)/.exec(screen.split("\n")[0] ?? "")?.[1]), ["7/7 Modelos"], "sólo Modelos, sin caminos rápidos");
});

async function save(kb: MemoryKb | Awaited<ReturnType<typeof createHttpKb>>, trustDir: string) {
	const target = key(kb); const signal = AbortSignal.timeout(5000);
	const prepared = await prepareFoundationsSave(kb, target, block(), signal);
	return commitFoundationsSave(kb, target, block(), prepared, { trustDir, now: () => "2026-11-18T04:00:00Z", signal });
}
test("foundations_setup v2: fallo no deja aceptación pendiente; éxito guarda sólo registro v2 sin clave de retry", async (t) => {
	const kb = memoryKb({ products: ["repo"] }); kb.perillas("repo", HUMAN); const dir = foundationsDir(await tempDir(t));
	kb.hook = (tool) => tool === "guardar" ? "error" : undefined; await assert.rejects(save(kb, dir), /KB no disponible/); assert.equal(await readTrust(dir, key(kb)), undefined);
	kb.hook = () => {}; await save(kb, dir); const stored: unknown = JSON.parse(await readFile(trustPath(dir, key(kb)), "utf8"));
	assert.deepEqual(Object.keys(stored && typeof stored === "object" ? stored : {}).sort(), ["accepted", "deferred", "kbUrl", "product", "repo", "version"]);
});
// Mantener el transporte real de Pi por HTTP: cambios de versión no pueden simular éxito de persistencia.
async function createHttpKb(t: TestContext) {
	const kb = await mockKb(t, { products: ["repo"] }); kb.perillas("repo", HUMAN);
	const client = createKbClient({ url: kb.url, agentDir: await tempDir(t), enabled: true });
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>(); const tools = new Map<string, ToolDefinition>();
	const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); }, registerTool: (definition: ToolDefinition) => { tools.set(definition.name, definition); }, registerToolRenderer: () => {}, registerCommand: () => {}, registerMcpServer: () => {},
		getMcpServers: () => [{ name: "harness-kb", config: { url: kb.url, exposure: "deferred" }, extensionPath: "omi-kb" }], getAllTools: () => [], getActiveTools: () => [], setActiveTools: () => {} } as unknown as ExtensionAPI;
	const ctx = { cwd: await tempDir(t), modelRegistry: {}, hasUI: false, isProjectTrusted: () => true, ui: { notify() {} } };
	await client.extension().factory(pi);
	for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
	t.after(async () => { for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown" }, ctx); });
	assert.deepEqual(await client.ready(ctx.cwd, AbortSignal.timeout(5000)), { ready: true }); return Object.assign(client, { mock: kb });
}
test("foundations_setup v2: MCP HTTP real conserva bytes y recupera una respuesta perdida sin duplicar", async (t) => {
	const kb = await createHttpKb(t); let first = true;
	kb.mock.hook = (tool) => { if (tool === "guardar" && first) { first = false; return "drop"; } };
	const pin = await save(kb, foundationsDir(await tempDir(t))); const saved = kb.mock.documents.filter((doc) => doc.cuerpo.includes("omi-foundations"));
	assert.equal(saved.length, 1); assert.ok(saved[0]!.cuerpo.startsWith(HUMAN)); assert.equal(pin.docId, saved[0]!.id);
});
// De #63: cada fallo del guardado dice en qué quedó la KB.
test("foundations_setup v2: los fallos del guardado dicen en qué quedó la KB", async (t) => {
	const kb = memoryKb({ products: ["repo"] }); kb.perillas("repo", `${HUMAN}\n${renderFoundationsBlock(block())}\n`);
	const target = key(kb); const trustDir = foundationsDir(await tempDir(t)); const now = () => "2026-11-19T00:00:00Z";
	const next = block(["git push *"]); const signal = AbortSignal.timeout(5000);
	const stage = (expected: string) => (error: unknown) => error instanceof FoundationsSaveError && error.stage === expected;
	await assert.rejects(prepareFoundationsSave(kb, target, next, signal, "0".repeat(64)), stage("conflict"));
	const prepared = await prepareFoundationsSave(kb, target, next, signal, foundationsHash(block()));
	kb.perillas("repo", `${HUMAN}\n${renderFoundationsBlock(block(["otro"]))}\n`);
	await assert.rejects(commitFoundationsSave(kb, target, next, prepared, { trustDir, now, signal }), stage("conflict"));
	const fresh = await prepareFoundationsSave(kb, target, next, signal);
	kb.hook = (tool) => tool === "guardar" ? "error" : undefined;
	await assert.rejects(commitFoundationsSave(kb, target, next, fresh, { trustDir, now, signal }), stage("unconfirmed"));
	kb.hook = () => {};
	await assert.rejects(commitFoundationsSave(kb, target, next, fresh, { trustDir, now, signal, writeAcceptance: async () => { throw new Error("disco lleno"); } }), stage("saved"));
});
test("foundations_setup: un bloque inválido se avisa al abrir y al guardar; uno del formato anterior abre como sin configurar y Guardar lo reemplaza", async (t) => {
	const legacy = "```omi-foundations\n" + JSON.stringify({ version: 1, repo: REPO, comandos: ["NO-HEREDAR"], politica: { arranque: "auto", receta: "auto", fuera_de_catalogo: "auto", push_pr: "auto" } }) + "\n```\n";
	for (const [name, body, expected] of [["sin bloque", HUMAN, undefined], ["v1", `${HUMAN}\n${legacy}`, undefined], ["inválido", `${HUMAN}\n\`\`\`omi-foundations\n{ roto\n\`\`\`\n`, /el bloque inválido de la KB/]] as const) {
		const f = await fixture(t, body); f.uiControl.foundations = name === "v1" ? keepAndSave : () => [KEYS.esc]; await f.start(); await f.run("omi-foundations");
		const screen = f.foundationsScreens[0]!.join("\n").replace(/\s+/g, " ");
		assert.doesNotMatch(screen, /\bv[12]\b|obsolet|Abrir no acepta/i, name); assert.doesNotMatch(screen, /NO-HEREDAR/, name);
		if (expected) assert.match(screen, expected, name); else assert.doesNotMatch(screen, /inválid/i, name);
		if (name !== "v1") continue;
		const saved = f.kb.documents.at(-1)!.cuerpo; assert.ok(saved.startsWith(HUMAN)); assert.doesNotMatch(saved, /NO-HEREDAR|"version": 1/);
		assert.deepEqual(parseFoundations(saved, REPO), { status: "valid", block: fresh(), hash: foundationsHash(fresh()), span: (parseFoundations(saved, REPO) as { span: [number, number] }).span });
		assert.doesNotMatch(f.messages.at(-1) ?? "", /\bv2\b/, "el aviso de guardado no habla de versiones");
	}
});
test("foundations_setup: abrir muestra una espera mientras lee la KB; Esc la cancela sin abrir nada ni guardar", async (t) => {
	const f = await fixture(t); f.uiControl.foundations = () => [KEYS.esc]; await f.start();
	await f.run("omi-foundations");
	assert.deepEqual(f.loaderTitles, ["Leyendo la configuración de la KB"]); assert.equal(f.foundationsScreens.length, 1);
	f.uiControl.cancelLoader = true; await f.run("omi-foundations");
	assert.equal(f.foundationsScreens.length, 1, "cancelar la lectura no abre nada"); assert.equal(saves(f.kb), 0);
	assert.match(f.messages.at(-1) ?? "", /Lectura cancelada/);
});
