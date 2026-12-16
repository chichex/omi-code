// #133 (Fase 0 de OMI Flow): OMI carga los perfiles sin el harness. La tabla muestra el Orquestador, desde la Fase 1 el
// Implementador, desde la Fase 3 una fila por lente de `pr` y, desde #150, la del verificador; lo guardado en las otras filas se conserva, el Orquestador es el
// modelo del chat y no hay comandos ni tools del harness.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDir } from "../src/core/paths.ts";
import { modelProfileStore } from "../src/profiles/store.ts";
import { profilesExtension } from "../src/tui/profiles/extension.ts";
import { PROFILE_EDIT_EVENT, sessionProfileView } from "../src/tui/profiles/view.ts";
import { profilesFixture } from "./helpers/profiles.ts";
import { testIo } from "./helpers/io.ts";

const K = { enter: "\r", esc: "\x1b", save: "\x13" };
const physical = (provider: string) => ({ provider, id: "same/model", name: `Modelo ${provider}`, api: "openai-completions", baseUrl: "https://example.invalid", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192, cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 } });

async function withProfiles(t: Parameters<typeof profilesFixture>[0]) {
	const pending: Promise<void>[] = [];
	const f = await profilesFixture(t, { deps: { background: (work) => { pending.push(work); } } });
	const settled = async () => { for (let seen = -1; seen !== pending.length;) { seen = pending.length; await Promise.all(pending); } };
	Reflect.set(f.context.modelRegistry, "getAvailable", () => [physical("uno"), physical("dos")]);
	const find = f.context.modelRegistry.find;
	Reflect.set(f.context.modelRegistry, "find", (provider: string, id: string) => provider === "uno" || provider === "dos" ? physical(provider) : find(provider, id));
	const file = f.manager.getSessionFile()!;
	const edit = async (keys: readonly string[]) => { f.uiControl.profiles = () => keys; await f.emitBus(PROFILE_EDIT_EVENT, { sessionFile: file, favorites: [] }); await settled(); };
	return Object.assign(f, { file, settled, edit, store: modelProfileStore(agentDir(f.home)) });
}

test("omi-profiles: se llama así y no registra comandos ni tools", async (t) => {
	const f = await withProfiles(t);
	const extension = profilesExtension(testIo({ homeDir: f.home }), []);
	assert.equal(typeof extension === "function" ? undefined : extension.name, "omi-profiles");
	// El fixture también carga omi_ask, de las preguntas: es lo único que queda.
	assert.deepEqual([...f.tools.keys()], ["omi_ask"]);
	assert.deepEqual(f.commandNames(), []);
});

test("omi-profiles: la tabla muestra el Orquestador, la Exploración (que toma lo elegido en Explorar), el Planificador con un lente de plan por fila, el Implementador (que toma lo elegido en Implementar) y un lente de pr por fila; conserva las otras filas y lo guardado pasa a ser el modelo del chat", async (t) => {
	const f = await withProfiles(t);
	const hidden = { "ship.consistency": { provider: "dos", id: "same/model", thinking: "high" as const } }, implement = { provider: "dos", id: "same/model" }, explore = { provider: "uno", id: "same/model", thinking: "low" as const };
	// «Clasificar» ya no existe: el triage lo hace el Orquestador. Si un perfil la tiene, se borra al leerlo.
	await f.store.saveCatalog({ version: 1, defaultProfile: "Rápido", profiles: [{ name: "Rápido", models: { implement, explore, classify: implement, ...hidden } }] });
	await f.attach(); await f.settled();
	// La subvista de OMI › p: el estado y la grilla, sin trabajo activo.
	const view = sessionProfileView(f.file)!;
	const planLenses = ["refuter", "consistency", "completeness", "security", "quality", "breaking_changes", "best_practices"];
	assert.deepEqual(view.rows.map((row) => row.key), ["orchestrator", "explorer", "planner", ...planLenses.map((lens) => `plan.${lens}`), "plan.verificador", "implementer", "pr.consistency", "pr.quality", "pr.breaking_changes", "pr.best_practices", "pr.security", "pr.completeness", "pr.verificador"]);
	assert.deepEqual(view.rows.slice(1, 3).map((row) => row.label), ["Exploración", "Planificador"]);
	assert.deepEqual(view.rows.filter((row) => row.key.startsWith("plan.")).map((row) => row.label), [...planLenses.map((lens) => `plan · ${lens}`), "plan · verificador"]);
	assert.deepEqual(view.rows.filter((row) => row.key.startsWith("pr.")).map((row) => row.label), ["pr · consistency", "pr · quality", "pr · breaking_changes", "pr · best_practices", "pr · security", "pr · completeness", "pr · verificador"]);
	// Enter sobre la celda del Orquestador: uno/same/model con el effort que propone el selector; Ctrl+S guarda.
	await f.edit([K.enter, "u", "n", "o", K.enter, K.enter, K.save]);
	const screen = f.profileScreens.at(-1)![0]!;
	assert.match(screen, /Orquestador/); assert.match(screen, /Implementador/); assert.match(screen, /Implementador\s+│ model/, "el Implementador ya trae lo de Implementar"); assert.match(screen, /Exploración\s+│ model · low/, "la Exploración ya trae lo de Explorar");
	assert.match(screen, /pr · breaking_changes\s+│/, "la etiqueta más larga entra entera"); assert.match(screen, /pr · security\s+│/); assert.match(screen, /pr · verificador\s+│/, "el verificador de #150 tiene su fila, vacía");
	for (const gone of [/Implementar/, /Explorar/, /Clasificar/, /Verificar/, /Review local/]) assert.doesNotMatch(screen, gone);
	const saved = (await f.store.readCatalog()).profiles[0]!;
	assert.deepEqual(saved.orchestrator, { provider: "uno", id: "same/model", thinking: "medium" });
	assert.deepEqual(saved.models, { explorer: explore, implementer: implement, ...hidden }, "Implementar pasa a Implementador, Explorar a Exploración, Clasificar se borra y lo demás queda guardado para las fases siguientes");
	assert.equal(f.context.model?.provider, "uno", "el chat usa el Orquestador guardado");
	assert.ok(f.messages.includes("Perfiles guardados."), f.messages.join("\n"));
	assert.ok(!f.messages.some((message) => /trabajo|harness|omi-work/.test(message)), f.messages.join("\n"));
});

test("omi-profiles: lo que estaba en Review local pasa a todas las filas pr · <lente> y la tabla las muestra con ese modelo", async (t) => {
	const f = await withProfiles(t);
	const review = { provider: "dos", id: "same/model" };
	await f.store.saveCatalog({ version: 1, defaultProfile: "Rápido", profiles: [{ name: "Rápido", models: { reviewLocal: review, "pr.quality": { provider: "uno", id: "same/model" } } }] });
	await f.attach(); await f.settled();
	const view = sessionProfileView(f.file)!, profile = view.catalog.profiles[0]!;
	assert.deepEqual(view.rows.filter((row) => row.key.startsWith("pr.")).map((row) => [row.key, profile.models[row.key]]), [["pr.consistency", review], ["pr.quality", { provider: "uno", id: "same/model" }], ["pr.breaking_changes", review], ["pr.best_practices", review], ["pr.security", review], ["pr.completeness", review], ["pr.verificador", undefined]], "la que ya estaba elegida gana, y Review local no alimenta al verificador: no es un lente");
	assert.equal(profile.models.reviewLocal, undefined, "Review local se borró después de copiarse a todas");
	assert.equal((await f.store.readCatalog()).profiles[0]!.models.reviewLocal, undefined);
});

test("omi-profiles: al arrancar, el chat toma el Orquestador del perfil predeterminado", async (t) => {
	const f = await withProfiles(t);
	await f.store.saveCatalog({ version: 1, defaultProfile: "Rápido", profiles: [{ name: "Rápido", orchestrator: { provider: "dos", id: "same/model", thinking: "low" }, models: {} }] });
	await f.attach(); await f.settled();
	assert.deepEqual([f.context.model?.provider, f.context.thinkingLevel], ["dos", "low"]);
	assert.ok(f.messages.includes("Perfil Rápido: el chat usa dos/same/model · low."), f.messages.join("\n"));
});
