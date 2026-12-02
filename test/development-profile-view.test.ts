import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProfileCatalog } from "../src/harness/model-profiles.ts";
import { editLocalProfiles } from "../src/tui/development-profile-editor.ts";
import { developmentProfiles, type DevelopmentProfiles } from "../src/tui/development-profile-selection.ts";
import { SESSION_PROFILE_ENTRY, copySessionProfile, resolveSessionProfile, sessionProfileName } from "../src/tui/development-profile-session.ts";
import { PROFILE_EDIT_EVENT, PROFILE_EVENT, PROFILE_FAVORITES_EVENT, PROFILE_REFRESH_EVENT, clearProfileView, profileFavorites, profileViewError, sessionProfileView, storeProfileView } from "../src/tui/development-profile-view.ts";
import { developmentFixture } from "./helpers/development.ts";
import { profilesViewLines } from "../src/tui/workspace/profiles-view.ts";
import type { ProfilesTableResult } from "../src/tui/workspace/profiles-table.ts";
import { tempDir } from "./helpers/io.ts";

const catalog: ProfileCatalog = {
	version: 1,
	defaultProfile: "Rápido",
	profiles: [{ name: "Rápido", models: {} }, { name: "Cuidadoso", models: {} }],
};
const follows = { explicit: undefined, effective: "Rápido" };
/** Una sesión mínima: sólo la rama con sus entradas custom. */
function branch(...chosen: (string | null)[]) {
	const entries = chosen.map((profile) => ({ type: "custom", customType: SESSION_PROFILE_ENTRY, data: { profile } }));
	return { sessionManager: { getBranch: () => entries } } as never;
}
/** Lo que devuelve la tabla al cerrarse, sin montarla: el editor sólo decide qué se escribe. */
const closes = (result: Partial<ProfilesTableResult> & Pick<ProfilesTableResult, "status">) => async (draft: { catalog: ProfileCatalog; session: string | null }): Promise<ProfilesTableResult> => ({ favorites: [], confirmed: result.status === "saved", ...draft, ...result });

test("contrato de perfiles conserva catálogo, perfil de la sesión, errores y aislamiento por sessionFile", () => {
	const first = "/tmp/omi-profile-view/../profile.json", second = "/tmp/other-profile.json";
	const snapshot = { catalog, session: { explicit: "Cuidadoso", effective: "Cuidadoso" }, work: { selection: null } };
	storeProfileView(first, snapshot);
	storeProfileView(second, { catalog, session: follows, work: { selection: undefined } });
	assert.deepEqual(sessionProfileView("/tmp/profile.json"), snapshot);
	assert.equal(PROFILE_EVENT, "omi:profiles");
	assert.equal(PROFILE_EDIT_EVENT, "omi:profiles:edit");
	assert.equal(PROFILE_FAVORITES_EVENT, "omi:profiles:favorites");
	assert.deepEqual(sessionProfileView(second)?.session, follows, "otra sesión conserva su propio snapshot");
	assert.equal(sessionProfileView(second)?.work?.selection, undefined, "trabajo legado no se interpreta como ningún perfil");
	clearProfileView(first, "falló la lectura");
	assert.equal(sessionProfileView(first), undefined, "una lectura fallida no conserva un snapshot viejo como estado actual");
	assert.equal(profileViewError(first), "falló la lectura", "la vista explica que r permite reintentar");
	assert.equal(profileViewError(second), undefined, "el error de una sesión no contamina otra");
	assert.deepEqual(sessionProfileView(second)?.session, follows, "borrar una sesión no altera la otra");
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
		forNewWork: chosen => backing.forNewWork(chosen),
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

test("presenter de Perfiles muestra la grilla, el perfil de la sesión, la captura fijada, el legado y un elegido que ya no existe", () => {
	const theme = { fg: (_tone: string, value: string) => value, bold: (value: string) => value, style: (value: string) => value, appearance: "dark", getColorMode: () => "truecolor" } as never;
	const filled: ProfileCatalog = { ...catalog, profiles: [{ name: "Rápido", orchestrator: { provider: "anthropic", id: "claude-sonnet-5-5", thinking: "medium" }, models: { classify: { provider: "anthropic", id: "claude-haiku-5-5" } } }, catalog.profiles[1]!] };
	const named = profilesViewLines(theme, { catalog: filled, session: { explicit: "Cuidadoso", effective: "Cuidadoso" }, work: { selection: { name: "Cuidadoso", models: {} } } }, 132).join("\n");
	assert.match(named, /Rápido ★\s+│ Cuidadoso ▸/, "la misma grilla que la tabla, con ★ y ▸"); assert.match(named, /Orquestador\s+│ sonnet-5-5 · medium\s+│ ·/); assert.match(named, /Clasificar\s+│ haiku-5-5/);
	assert.doesNotMatch(named, /\[sonnet|\[·/, "sin cursor: es de sólo lectura");
	assert.match(named, /Enter editar la tabla/); assert.match(named, /Esta sesión: Cuidadoso · elegido acá/); assert.match(named, /Predeterminado de esta máquina: Rápido/); assert.match(named, /Trabajo activo: Cuidadoso · fijado/);
	const legacy = profilesViewLines(theme, { catalog: { ...catalog, defaultProfile: null }, session: { explicit: undefined, effective: null }, work: { selection: undefined } }, 132).join("\n");
	assert.match(legacy, /Esta sesión: ningún perfil\s/); assert.match(legacy, /Predeterminado de esta máquina: ningún perfil/); assert.match(legacy, /sin selección guardada · legado/);
	const follow = profilesViewLines(theme, { catalog, session: follows, work: undefined }, 132).join("\n");
	assert.match(follow, /Esta sesión: Rápido · el predeterminado/); assert.match(follow, /Trabajo activo: no hay un trabajo del harness/);
	const missing = profilesViewLines(theme, { catalog, session: { explicit: "Borrado", effective: "Rápido", missing: "Borrado" }, work: undefined }, 132).join("\n");
	assert.match(missing, /Esta sesión: Rápido · el predeterminado/); assert.match(missing, /El perfil elegido acá \(«Borrado»\) ya no existe: elegí otro en la tabla\./);
	const many = profilesViewLines(theme, { catalog: { version: 1, defaultProfile: null, profiles: Array.from({ length: 9 }, (_, index) => ({ name: `P${index + 1}`, models: {} })) }, session: { explicit: "P9", effective: "P9" }, work: undefined }, 80).join("\n");
	assert.match(many, /P9 ▸/, "si no entran todos, se ve el de la sesión"); assert.match(many, /Se ven 3 de 9 perfiles: Enter abre la tabla completa\./);
	assert.match(profilesViewLines(theme, { catalog: { version: 1, defaultProfile: null, profiles: [] }, session: { explicit: undefined, effective: null }, work: undefined }, 132).join("\n"), /Todavía no hay perfiles\./);
	const failed = profilesViewLines(theme, undefined, 132, "lectura local fallida").join("\n");
	assert.match(failed, /No se pudieron leer los perfiles: lectura local fallida\. r vuelve a intentar/);
});

test("perfil de la sesión: la última elección de la rama manda, null vuelve al predeterminado y viaja a la sesión que nace de ella", () => {
	assert.equal(sessionProfileName(branch()), undefined);
	assert.equal(sessionProfileName(branch("Rápido", "Cuidadoso")), "Cuidadoso");
	assert.equal(sessionProfileName(branch("Cuidadoso", null)), undefined, "dejar de elegir no es elegir «ninguno»");
	const copied: unknown[] = [];
	copySessionProfile(branch("Cuidadoso"), { appendCustomEntry: (type, data) => copied.push([type, data]) });
	copySessionProfile(branch(), { appendCustomEntry: (type, data) => copied.push([type, data]) });
	assert.deepEqual(copied, [[SESSION_PROFILE_ENTRY, { profile: "Cuidadoso" }]], "sin elección no se inventa una en la sesión nueva");
	assert.deepEqual(resolveSessionProfile(catalog, undefined), { profile: catalog.profiles[0] });
	assert.deepEqual(resolveSessionProfile(catalog, "Cuidadoso"), { profile: catalog.profiles[1] });
	assert.deepEqual(resolveSessionProfile(catalog, "Borrado"), { profile: catalog.profiles[0], missing: "Borrado" }, "la vista cae al predeterminado y lo avisa");
	assert.deepEqual(resolveSessionProfile({ ...catalog, defaultProfile: null }, undefined), { profile: null });
});

test("un trabajo nuevo fija el perfil de la sesión sin gastarlo, y no arranca con otro si el elegido ya no existe", async t => {
	const profiles = developmentProfiles(await tempDir(t)); await profiles.saveCatalog(catalog);
	assert.deepEqual(await profiles.forNewWork(undefined), { selection: catalog.profiles[0] });
	for (let work = 0; work < 2; work++) assert.deepEqual(await profiles.forNewWork("Cuidadoso"), { selection: catalog.profiles[1] }, "vale para todos los trabajos de la sesión");
	await assert.rejects(profiles.forNewWork("Borrado"), /El perfil elegido para esta sesión ya no existe\. Elegí otro en Perfiles/);
	await profiles.saveCatalog({ ...catalog, defaultProfile: null });
	assert.deepEqual(await profiles.forNewWork(undefined), { selection: null }, "sin predeterminado ni elección: ningún perfil, explícito");
});

test("los favoritos del selector sólo se leen del evento de la propia sesión", () => {
	assert.deepEqual(profileFavorites({ sessionFile: "/tmp/a/../s.jsonl", favorites: ["p/m", 7, "x".repeat(600)] }, "/tmp/s.jsonl"), ["p/m"]);
	assert.equal(profileFavorites({ sessionFile: "/tmp/otra.jsonl", favorites: ["p/m"] }, "/tmp/s.jsonl"), undefined);
	assert.equal(profileFavorites({ sessionFile: "/tmp/s.jsonl" }, "/tmp/s.jsonl"), undefined); assert.equal(profileFavorites(undefined, "/tmp/s.jsonl"), undefined);
});

test("editor local guarda el catálogo y la elección de la sesión sólo cuando la tabla se guardó", async t => {
	const home = await tempDir(t), profiles = developmentProfiles(home);
	await profiles.saveCatalog(catalog);
	let chosen: string | undefined; const selected: (string | null)[] = [];
	const input = { profiles, session: () => chosen, selectSession: (name: string | null) => { selected.push(name); chosen = name ?? undefined; } };
	const after = { ...catalog, defaultProfile: null };
	let opened: unknown;
	const result = await editLocalProfiles({ ...input, open: (draft) => { opened = draft; return closes({ status: "saved", catalog: after, session: "Cuidadoso", favorites: ["p/m"] })(draft); } });
	assert.deepEqual(opened, { catalog, session: null }, "la tabla abre sobre lo leído");
	assert.deepEqual(result, { status: "saved", favorites: ["p/m"], confirmed: true });
	assert.deepEqual(await developmentProfiles(home).readCatalog(), after, "el catálogo sobrevive a reiniciar la instancia");
	assert.deepEqual(selected, ["Cuidadoso"]);
	// Guardar sólo la elección de la sesión no reescribe el catálogo; volver al predeterminado se guarda como null.
	let writes = 0; const counting = { readCatalog: profiles.readCatalog, saveCatalog: async (value: ProfileCatalog) => { writes++; await profiles.saveCatalog(value); } };
	assert.deepEqual(await editLocalProfiles({ ...input, profiles: counting, open: closes({ status: "saved", session: null }) }), { status: "saved", favorites: [], confirmed: true });
	assert.equal(writes, 0); assert.deepEqual(selected, ["Cuidadoso", null]);
	for (const status of ["cancelled", "unchanged"] as const) {
		assert.deepEqual(await editLocalProfiles({ ...input, profiles: counting, open: closes({ status, catalog, session: "Rápido", favorites: ["p/otro"] }) }), { status, favorites: ["p/otro"], confirmed: false }, "los favoritos vuelven aunque no se guarde");
	}
	{
		// Ctrl+S sin cambios: no escribe, pero avisa que la persona lo pidió.
		assert.deepEqual(await editLocalProfiles({ ...input, profiles: counting, open: closes({ status: "unchanged", confirmed: true }) }), { status: "unchanged", favorites: [], confirmed: true });
	}
	assert.deepEqual(await editLocalProfiles({ ...input, profiles: counting, open: async () => undefined }), { status: "cancelled" }, "una tabla cerrada por otra UI no guarda");
	assert.equal(writes, 0); assert.deepEqual(selected, ["Cuidadoso", null]); assert.deepEqual(await profiles.readCatalog(), after);
});

test("editor local rechaza una segunda edición mientras la primera sigue abierta", async t => {
	const profiles = developmentProfiles(await tempDir(t)); await profiles.saveCatalog(catalog);
	let entered!: () => void, release!: () => void;
	const enteredFirst = new Promise<void>(resolve => { entered = resolve; });
	const releaseFirst = new Promise<void>(resolve => { release = resolve; });
	const input = { profiles, session: () => undefined, selectSession: () => {} };
	const first = editLocalProfiles({ ...input, open: async draft => { entered(); await releaseFirst; return closes({ status: "saved", session: "Cuidadoso" })(draft); } });
	await enteredFirst;
	await assert.rejects(editLocalProfiles({ ...input, open: closes({ status: "saved" }) }), /Ya hay una edición de perfiles abierta/);
	release(); assert.equal((await first).status, "saved");
	assert.equal((await editLocalProfiles({ ...input, open: closes({ status: "unchanged" }) })).status, "unchanged", "al cerrarse la primera, el candado se libera");
});

test("editor local no pisa un catálogo ni una elección de sesión que cambiaron mientras la tabla estaba abierta", async t => {
	const profiles = developmentProfiles(await tempDir(t));
	await profiles.saveCatalog(catalog);
	let chosen: string | undefined; const selected: (string | null)[] = [];
	const input = { profiles, session: () => chosen, selectSession: (name: string | null) => { selected.push(name); } };
	const concurrent = { ...catalog, defaultProfile: "Cuidadoso" };
	await assert.rejects(editLocalProfiles({ ...input, open: async draft => { await profiles.saveCatalog(concurrent); return closes({ status: "saved", catalog: { ...catalog, defaultProfile: null }, session: "Rápido" })(draft); } }), /Otro menú cambió los perfiles mientras editabas/);
	assert.deepEqual(await profiles.readCatalog(), concurrent, "no pisa la edición concurrente");
	await assert.rejects(editLocalProfiles({ ...input, open: async draft => { chosen = "Cuidadoso"; return closes({ status: "saved", session: "Rápido" })(draft); } }), /Otro menú cambió el perfil de esta sesión mientras editabas/);
	assert.deepEqual(selected, [], "tampoco la elección de la sesión");
	assert.deepEqual(await profiles.readCatalog(), concurrent);
});
