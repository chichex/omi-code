import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProfileCatalog } from "../src/harness/model-profiles.ts";
import { editLocalProfiles } from "../src/tui/development-profile-editor.ts";
import { developmentProfiles, type DevelopmentProfiles } from "../src/tui/development-profile-selection.ts";
import { PROFILE_EDIT_EVENT, PROFILE_EVENT, PROFILE_REFRESH_EVENT, clearProfileView, profileViewError, sessionProfileView, storeProfileView } from "../src/tui/development-profile-view.ts";
import { developmentFixture } from "./helpers/development.ts";
import { profilesViewLines } from "../src/tui/workspace/profiles-view.ts";
import { tempDir } from "./helpers/io.ts";
import { optionKey, scriptedAsk } from "./helpers/process-flow.ts";

const catalog: ProfileCatalog = {
	version: 1,
	defaultProfile: "Rápido",
	profiles: [{ name: "Rápido", models: {} }, { name: "Cuidadoso", models: {} }],
};
const sessionFile = "/tmp/omi-profile-view-session.json";

function editKeys(save: boolean) {
	let defaultQuestion = 0, nextChosen = false;
	return scriptedAsk((screen, title) => {
		if (/¿Qué perfil de modelos usa por defecto\?/.test(screen)) {
			return [optionKey(screen, ++defaultQuestion === 1 ? /^Editar perfiles$/ : /^Ningún perfil$/)];
		}
		if (/¿Qué hacés con los perfiles\?/.test(screen)) {
			return [optionKey(screen, nextChosen ? /^Listo/ : /^Usar uno sólo en el próximo trabajo$/)];
		}
		if (/¿Qué perfil usa sólo el próximo trabajo/.test(screen)) { nextChosen = true; return [optionKey(screen, /^Cuidadoso$/)]; }
		if (/Guardar perfiles locales/.test(title)) return [optionKey(screen, save ? /^Guardar$/ : /^Cancelar$/)];
		throw new Error(`Pantalla inesperada: ${title}\n${screen}`);
	}).ask;
}

test("contrato de perfiles conserva catálogo, next, errores y aislamiento por sessionFile", () => {
	const first = "/tmp/omi-profile-view/../profile.json", second = "/tmp/other-profile.json";
	const snapshot = { catalog, next: "Cuidadoso", work: { selection: null } };
	storeProfileView(first, snapshot);
	storeProfileView(second, { catalog, next: undefined, work: { selection: undefined } });
	assert.deepEqual(sessionProfileView("/tmp/profile.json"), snapshot);
	assert.equal(PROFILE_EVENT, "omi:profiles");
	assert.equal(PROFILE_EDIT_EVENT, "omi:profiles:edit");
	assert.equal(sessionProfileView(second)?.next, undefined, "otra sesión conserva su propio snapshot");
	assert.equal(sessionProfileView(second)?.work?.selection, undefined, "trabajo legado no se interpreta como ningún perfil");
	clearProfileView(first, "falló la lectura");
	assert.equal(sessionProfileView(first), undefined, "una lectura fallida no conserva un snapshot viejo como estado actual");
	assert.equal(profileViewError(first), "falló la lectura", "la vista explica que r permite reintentar");
	assert.equal(profileViewError(second), undefined, "el error de una sesión no contamina otra");
	assert.equal(sessionProfileView(second)?.next, undefined, "borrar una sesión no altera la otra");
	storeProfileView(first, snapshot);
	assert.equal(profileViewError(first), undefined, "una recarga exitosa borra el error anterior");
	for (let index = 0; index <= 50; index++) clearProfileView(`/tmp/omi-profile-errors/${index}.json`, `falló ${index}`);
	assert.equal(profileViewError("/tmp/omi-profile-errors/0.json"), undefined, "los errores más viejos también respetan el límite de sesiones");
	assert.equal(profileViewError("/tmp/omi-profile-errors/50.json"), "falló 50", "conserva el error más reciente");
});

test("el estado de perfiles filtra recargas ajenas e invalida y recupera publicaciones reales", async t => {
	let fail = true, reads = 0;
	let waitForRead: Promise<void> | undefined;
	let backing!: DevelopmentProfiles;
	const profiles: DevelopmentProfiles = {
		readCatalog: async () => { reads++; if (waitForRead) await waitForRead; if (fail) throw new Error("lectura local fallida"); return backing.readCatalog(); },
		saveCatalog: value => backing.saveCatalog(value),
		readSelection: work => backing.readSelection(work),
		pinSelection: (work, selection) => backing.pinSelection(work, selection),
		pendingName: file => backing.pendingName(file),
		selectNext: (file, name) => backing.selectNext(file, name),
		forNewWork: file => backing.forNewWork(file),
	};
	const pending: Promise<void>[] = [];
	const f = await developmentFixture(t, { deps: { profiles, background: work => { pending.push(work); } } });
	const settled = async () => { for (let seen = -1; seen !== pending.length;) { seen = pending.length; await Promise.all(pending); } };
	const file = f.manager.getSessionFile(); assert.ok(file);
	await settled();
	backing = developmentProfiles(f.home); await backing.saveCatalog(catalog); fail = false;
	const beforeForeignRefresh = reads;
	await f.emitBus(PROFILE_REFRESH_EVENT, { sessionFile: "/tmp/otra-sesion.jsonl" }); await settled();
	assert.equal(reads, beforeForeignRefresh, "una recarga de otra sesión no abre el lector local");
	await f.emitBus(PROFILE_REFRESH_EVENT, { sessionFile: file }); await settled();
	assert.deepEqual(sessionProfileView(file)?.catalog, catalog, "la recarga de la sesión publica el catálogo leído");
	fail = true;
	await f.emitBus(PROFILE_REFRESH_EVENT, { sessionFile: file }); await settled();
	assert.equal(sessionProfileView(file), undefined, "un fallo real de publicación invalida el snapshot anterior");
	assert.match(profileViewError(file) ?? "", /lectura local fallida/);
	fail = false;
	await f.emitBus(PROFILE_REFRESH_EVENT, { sessionFile: "/tmp/otra-sesion.jsonl" }); await settled();
	assert.equal(sessionProfileView(file), undefined, "la recarga ajena no recupera otra sesión");
	await f.emitBus(PROFILE_REFRESH_EVENT, { sessionFile: file }); await settled();
	assert.deepEqual(sessionProfileView(file)?.catalog, catalog, "la recarga propia recupera la publicación");
	assert.equal(profileViewError(file), undefined, "una publicación recuperada limpia su error");
	let releaseRead!: () => void;
	waitForRead = new Promise(resolve => { releaseRead = resolve; });
	await f.emitBus(PROFILE_REFRESH_EVENT, { sessionFile: file });
	assert.equal(sessionProfileView(file), undefined, "una lectura pendiente no presenta la captura anterior como estado vigente");
	waitForRead = undefined; releaseRead(); await settled();
	assert.deepEqual(sessionProfileView(file)?.catalog, catalog, "la publicación pendiente recupera el snapshot al terminar");
});

test("presenter de Perfiles distingue predeterminado, next, captura fijada, legado y catálogo", () => {
	const theme = { fg: (_tone: string, value: string) => value, bold: (value: string) => value, style: (value: string) => value, appearance: "dark", getColorMode: () => "truecolor" } as never;
	const named = profilesViewLines(theme, { catalog, next: undefined, work: { selection: { name: "Cuidadoso", models: {} } } }, 132).join("\n");
	assert.match(named, /Predeterminado local: Rápido/); assert.match(named, /Próximo trabajo: usa el predeterminado local/); assert.match(named, /Trabajo activo: Cuidadoso · fijado/);
	const legacy = profilesViewLines(theme, { catalog: { ...catalog, defaultProfile: null }, next: undefined, work: { selection: undefined } }, 132).join("\n");
	assert.match(legacy, /Predeterminado local: ningún perfil/); assert.match(legacy, /sin selección guardada · legado/); assert.match(legacy, /Un perfil disponible no queda seleccionado por existir/);
	const failed = profilesViewLines(theme, undefined, 132, "lectura local fallida").join("\n");
	assert.match(failed, /No se pudieron leer los perfiles: lectura local fallida\. r vuelve a intentar/);
});

test("editor local guarda default ninguno y la elección one-shot sin KB", async t => {
	const home = await tempDir(t), profiles = developmentProfiles(home);
	await profiles.saveCatalog(catalog);
	const result = await editLocalProfiles({ profiles, sessionFile, models: () => [], ask: editKeys(true) });
	assert.equal(result, "saved");
	assert.deepEqual(await profiles.readCatalog(), { ...catalog, defaultProfile: null }, "ningún perfil queda como predeterminado explícito");
	assert.equal(profiles.pendingName(sessionFile), "Cuidadoso");
	const restarted = developmentProfiles(home);
	assert.deepEqual(await restarted.readCatalog(), { ...catalog, defaultProfile: null }, "el predeterminado local sobrevive a reiniciar la instancia");
	assert.equal(restarted.pendingName(sessionFile), undefined, "la elección next no se vuelve persistente al reiniciar");
});

test("editor local rechaza una segunda edición mientras la primera sigue abierta", async t => {
	const profiles = developmentProfiles(await tempDir(t)); await profiles.saveCatalog(catalog);
	let entered!: () => void, release!: () => void;
	const enteredFirst = new Promise<void>(resolve => { entered = resolve; });
	const releaseFirst = new Promise<void>(resolve => { release = resolve; });
	const ask = editKeys(true);
	const first = editLocalProfiles({ profiles, sessionFile, models: () => [], ask: async batch => {
		entered(); await releaseFirst; return ask(batch);
	} });
	await enteredFirst;
	await assert.rejects(editLocalProfiles({ profiles, sessionFile, models: () => [], ask: editKeys(true) }), /Ya hay una edición de perfiles abierta/);
	release(); assert.equal(await first, "saved");
});

test("editor local cancelado no escribe y el guardado detecta una edición concurrente", async t => {
	const profiles = developmentProfiles(await tempDir(t));
	await profiles.saveCatalog(catalog);
	assert.equal(await editLocalProfiles({ profiles, sessionFile, models: () => [], ask: editKeys(false) }), "cancelled");
	assert.deepEqual(await profiles.readCatalog(), catalog);
	assert.equal(profiles.pendingName(sessionFile), undefined);
	const ask = editKeys(true);
	await assert.rejects(editLocalProfiles({ profiles, sessionFile, models: () => [], ask: async (batch) => {
		if (/Guardar perfiles locales/.test(batch.title)) await profiles.saveCatalog({ ...catalog, defaultProfile: "Cuidadoso" });
		return ask(batch);
	} }), /Otro menú cambió los perfiles mientras editabas/);
	assert.deepEqual(await profiles.readCatalog(), { ...catalog, defaultProfile: "Cuidadoso" }, "no pisa la edición concurrente");
	assert.equal(profiles.pendingName(sessionFile), undefined);
});
