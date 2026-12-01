import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProfileCatalog } from "../src/harness/model-profiles.ts";
import { editLocalProfiles } from "../src/tui/development-profile-editor.ts";
import { developmentProfiles } from "../src/tui/development-profile-selection.ts";
import { PROFILE_EDIT_EVENT, PROFILE_EVENT, clearProfileView, sessionProfileView, storeProfileView } from "../src/tui/development-profile-view.ts";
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

test("contrato de perfiles conserva catálogo, next y la diferencia entre null y undefined por sessionFile", () => {
	const file = "/tmp/omi-profile-view/../profile.json";
	const snapshot = { catalog, next: "Cuidadoso", work: { selection: null } };
	storeProfileView(file, snapshot);
	assert.deepEqual(sessionProfileView("/tmp/profile.json"), snapshot);
	assert.equal(PROFILE_EVENT, "omi:profiles");
	assert.equal(PROFILE_EDIT_EVENT, "omi:profiles:edit");
	storeProfileView(file, { catalog, next: undefined, work: { selection: undefined } });
	const current = sessionProfileView(file);
	assert.equal(current?.next, undefined, "sin elección one-shot conserva undefined");
	assert.equal(current?.work?.selection, undefined, "trabajo legado no se interpreta como ningún perfil");
	clearProfileView(file);
	assert.equal(sessionProfileView(file), undefined, "una lectura fallida no conserva un snapshot viejo como estado actual");
});

test("presenter de Perfiles distingue predeterminado, next, captura fijada, legado y catálogo", () => {
	const theme = { fg: (_tone: string, value: string) => value, bold: (value: string) => value, style: (value: string) => value, appearance: "dark", getColorMode: () => "truecolor" } as never;
	const named = profilesViewLines(theme, { catalog, next: undefined, work: { selection: { name: "Cuidadoso", models: {} } } }, 132).join("\n");
	assert.match(named, /Predeterminado local: Rápido/); assert.match(named, /Próximo trabajo: usa el predeterminado local/); assert.match(named, /Trabajo activo: Cuidadoso · fijado/);
	const legacy = profilesViewLines(theme, { catalog: { ...catalog, defaultProfile: null }, next: undefined, work: { selection: undefined } }, 132).join("\n");
	assert.match(legacy, /Predeterminado local: ningún perfil/); assert.match(legacy, /sin selección guardada · legado/); assert.match(legacy, /Un perfil disponible no queda seleccionado por existir/);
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
