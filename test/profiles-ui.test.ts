// La tabla de Perfiles de punta a punta, como la abre OMI › p: crear perfiles, asignar modelo y effort por celda, elegir
// el de la sesión, y qué pasa con el chat, los favoritos y una tabla abierta al apagar la sesión.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDir } from "../src/core/paths.ts";
import { SESSION_PROFILE_ENTRY, sessionProfileName } from "../src/profiles/session.ts";
import { modelProfileStore } from "../src/profiles/store.ts";
import { PROFILE_EDIT_EVENT, PROFILE_FAVORITES_EVENT, sessionProfileView } from "../src/tui/profiles/view.ts";
import { profilesFixture } from "./helpers/profiles.ts";

const K = { down: "\x1b[B", enter: "\r", esc: "\x1b", save: "\x13" };
const type = (text: string) => [...text];
const physical = (provider: string, api = "openai-completions") => ({ provider, id: "same/model", name: `Modelo ${provider}`, api, baseUrl: "https://example.invalid", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192, cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 } });
/** Una sesión con la tabla a mano: lo que hace Enter en OMI › p, y lo que queda al terminar. */
async function withTable(t: Parameters<typeof profilesFixture>[0], args: string[] = []) {
	const pending: Promise<void>[] = [];
	const f = await profilesFixture(t, { args, deps: { background: work => { pending.push(work); } } });
	const settled = async () => { for (let seen = -1; seen !== pending.length;) { seen = pending.length; await Promise.all(pending); } };
	Reflect.set(f.context.modelRegistry, "getAvailable", () => [physical("uno"), physical("dos"), physical("virtual", "pi-virtual")]);
	const file = f.manager.getSessionFile()!;
	const open = async (keys: readonly string[], favorites: string[] = []) => { f.uiControl.profiles = () => keys; await f.emitBus(PROFILE_EDIT_EVENT, { sessionFile: file, favorites }); };
	/** La tabla abre después de leer el catálogo: espera a verla montada. */
	const shown = async (count: number) => { for (let turn = 0; f.profileScreens.length < count; turn++) { if (turn > 1000) throw new Error("La tabla de perfiles no abrió"); await new Promise((resolve) => setImmediate(resolve)); } };
	return Object.assign(f, { file, store: modelProfileStore(agentDir(f.home)), settled, open, shown, edit: async (keys: readonly string[], favorites: string[] = []) => { await open(keys, favorites); await settled(); } });
}

test("Perfiles: la tabla crea perfiles, asigna modelo y effort por celda y elige el de la sesión, sin cambiar el chat", async t => {
	const f = await withTable(t), chat = f.context.model;
	await f.edit([
		"n", ...type("Rápido"), K.enter, "n", ...type("Cuidadoso"), K.enter,
		// Cuidadoso › Planificador: dos/same/model con el effort que propone el selector.
		// (Orquestador, Exploración y Planificador: dos filas abajo del Orquestador.)
		K.down, K.down, K.enter, ...type("dos"), K.enter, K.enter,
		"u", K.save,
	], ["uno/same/model"]);
	const screens = f.profileScreens.at(-1)!;
	assert.match(screens[0]!, /Perfiles de modelos/); assert.match(screens[0]!, /Todavía no hay perfiles/);
	assert.doesNotMatch(screens.join("\n"), /virtual\/same/, "un modelo virtual no se ofrece para un perfil");
	const careful = { name: "Cuidadoso", models: { planner: { provider: "dos", id: "same/model", thinking: "medium" } } };
	assert.deepEqual(await f.store.readCatalog(), { version: 1, defaultProfile: "Rápido", profiles: [{ name: "Rápido", models: {} }, careful] }, "el primero queda predeterminado");
	assert.equal(sessionProfileName(f.context), "Cuidadoso", "la elección queda en la rama de la sesión");
	assert.deepEqual(sessionProfileView(f.file)?.session, { explicit: "Cuidadoso", effective: "Cuidadoso" }, "la subvista se entera sin releer a mano");
	assert.equal(f.messages.at(-1), "Perfiles guardados.");
	assert.equal(f.context.model, chat, "sin orquestador, editar perfiles no cambia el modelo del chat");

	// Esc dos veces descarta: ni el catálogo ni la elección de la sesión.
	await f.edit(["d", "u", K.esc, K.esc]);
	assert.match(f.messages.at(-1) ?? "", /Perfiles: se descartaron los cambios, no se guardó nada\./);
	assert.equal((await f.store.readCatalog()).defaultProfile, "Rápido"); assert.equal(sessionProfileName(f.context), "Cuidadoso");
	// Cerrar sin tocar nada no avisa ni escribe.
	const quiet = f.messages.length; await f.edit([K.esc]); assert.equal(f.messages.length, quiet);
	// «u» sobre el perfil ya elegido lo suelta: la sesión vuelve a seguir al predeterminado.
	await f.edit(["u", K.save]);
	assert.equal(sessionProfileName(f.context), undefined); assert.deepEqual(sessionProfileView(f.file)?.session, { explicit: undefined, effective: "Rápido" });
	// Una sesión armada a mano no puede meter secuencias de control en la vista.
	f.manager.appendCustomEntry(SESSION_PROFILE_ENTRY, { profile: "x\x1b[2Jy" });
	assert.equal(sessionProfileName(f.context), "x\x1b[2Jy");
});

test("Perfiles: los favoritos del selector vuelven al workspace, y la tabla no se abre en un turno ni sobrevive al apagado", async t => {
	const f = await withTable(t);
	const seen = () => f.busEvents.filter((item) => item.name === PROFILE_FAVORITES_EVENT).map((item) => item.event);
	await f.edit([K.esc], ["uno/same/model"]);
	assert.deepEqual(seen(), [{ sessionFile: f.file, favorites: ["uno/same/model"] }], "aunque se cierre sin guardar");
	const before = f.profileScreens.length;
	Reflect.set(f.context, "isIdle", () => false);
	await f.edit([K.esc]);
	assert.equal(f.profileScreens.length, before); assert.match(f.messages.at(-1) ?? "", /Esperá a que termine el turno antes de editar los perfiles\./);
	Reflect.set(f.context, "isIdle", () => true);
	// Una tabla abierta con cambios sin guardar se cierra con la sesión y no escribe nada.
	f.uiControl.profilesStayOpen = true;
	await f.open(["n", ...type("Huérfano"), K.enter]); await f.shown(before + 1);
	assert.match(f.profileScreens.at(-1)!.at(-1)!, /Huérfano ★/, "la tabla quedó abierta con su borrador");
	const notices = f.messages.length;
	await f.emit("session_shutdown"); await f.settled();
	assert.deepEqual((await f.store.readCatalog()).profiles, [], "el borrador no llegó al disco");
	assert.equal(f.messages.length, notices, "una sesión que se apaga no recibe avisos de la tabla");
	// El apagado también puede llegar mientras se lee el catálogo: la tabla ya no se abre sobre una sesión que no está.
	const late = await withTable(t); late.uiControl.profilesStayOpen = true;
	await late.open([K.esc]); await late.emit("session_shutdown"); await late.settled();
	assert.equal(late.profileScreens.length, 0, "no quedó un overlay huérfano");
});

// El orquestador es el modelo de la sesión: guardarlo en la tabla cambia el chat, sin pasar por un selector de modelo.
test("Perfiles: guardar un orquestador lo pone como modelo y effort del chat", async t => {
	const f = await withTable(t);
	const find = f.context.modelRegistry.find;
	Reflect.set(f.context.modelRegistry, "find", (provider: string, id: string) => provider === "uno" || provider === "dos" ? physical(provider) : find(provider, id));
	// Rápido › Orquestador: uno/same/model. El primero queda predeterminado y la sesión lo sigue.
	await f.edit(["n", ...type("Rápido"), K.enter, K.enter, ...type("uno"), K.enter, K.enter, K.save]);
	assert.deepEqual([f.context.model?.provider, f.context.thinkingLevel], ["uno", "medium"]);
	assert.ok(f.messages.includes("Perfil Rápido: el chat usa uno/same/model · medium."), f.messages.join("\n"));
	// Otro perfil, elegido para esta sesión con «u»: el chat pasa a su orquestador.
	await f.edit(["n", ...type("Cuidadoso"), K.enter, K.enter, ...type("dos"), K.enter, "\x1b[C", K.enter, "u", K.save]);
	assert.equal(f.context.model?.provider, "dos"); assert.equal(sessionProfileName(f.context), "Cuidadoso");
	assert.ok(f.messages.some((message) => /^Perfil Cuidadoso: el chat usa dos\/same\/model · /.test(message)));
	// Descartar la tabla no toca el chat.
	const before = f.context.model; await f.edit(["u", K.esc, K.esc]); assert.equal(f.context.model, before);
});

test("Perfiles: con --model en conflicto, Ctrl+S en la tabla aplica el orquestador aunque no haya nada que guardar", async t => {
	const f = await withTable(t, ["--model", "mock/mock"]);
	const find = f.context.modelRegistry.find;
	Reflect.set(f.context.modelRegistry, "find", (provider: string, id: string) => provider === "uno" ? physical(provider) : find(provider, id));
	await f.store.saveCatalog({ version: 1, defaultProfile: "Rápido", profiles: [{ name: "Rápido", orchestrator: { provider: "uno", id: "same/model", thinking: "low" }, models: {} }] });
	await f.attach(); await f.settled();
	assert.equal(f.context.model?.provider, "mock", "el flag gana en ese arranque");
	assert.ok(f.messages.some((message) => /El chat de este arranque usa --model mock\/mock\. .* se aplica al chat con Ctrl\+S en Perfiles \(OMI › p\)\.$/.test(message)), f.messages.join("\n"));
	// Esc no es pedirlo: el chat sigue con el modelo del flag.
	await f.edit([K.esc]); assert.equal(f.context.model?.provider, "mock");
	const writes = f.messages.length;
	await f.edit([K.save]);
	assert.deepEqual([f.context.model?.provider, f.context.thinkingLevel], ["uno", "low"], "lo que promete el aviso");
	assert.ok(!f.messages.slice(writes).some((message) => /Perfiles guardados/.test(message)), "no dice que guardó: no había cambios");
});
