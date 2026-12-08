import assert from "node:assert/strict";
import { test } from "node:test";
import { LEGACY_PROFILE_ROWS, ORCHESTRATOR_ROW, type ProfileCatalog } from "../src/harness/model-profiles.ts";
import { editLocalProfiles } from "../src/tui/development-profile-editor.ts";
import { developmentProfiles, type DevelopmentProfiles } from "../src/tui/development-profile-selection.ts";
import { SESSION_PROFILE_ENTRY, copySessionProfile, resolveSessionProfile, sessionProfileName } from "../src/tui/development-profile-session.ts";
import { PROFILE_EDIT_EVENT, PROFILE_EVENT, PROFILE_FAVORITES_EVENT, PROFILE_REFRESH_EVENT, clearProfileView, profileFavorites, profileViewError, sessionProfileView, storeProfileView } from "../src/tui/development-profile-view.ts";
import { developmentFixture } from "./helpers/development.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { profilesFocus, profilesViewLines } from "../src/tui/workspace/profiles-view.ts";
import type { ProfilesTableResult } from "../src/tui/workspace/profiles-table.ts";
import { tempDir } from "./helpers/io.ts";

const catalog: ProfileCatalog = {
	version: 1,
	defaultProfile: "Rápido",
	profiles: [{ name: "Rápido", models: {} }, { name: "Cuidadoso", models: {} }],
};
const follows = { explicit: undefined, effective: "Rápido" };
/** Las filas del harness viejo: estas pruebas miran la grilla con todas sus etapas. */
const rows = LEGACY_PROFILE_ROWS;
/** Una sesión mínima: sólo la rama con sus entradas custom. */
function branch(...chosen: (string | null)[]) {
	const entries = chosen.map((profile) => ({ type: "custom", customType: SESSION_PROFILE_ENTRY, data: { profile } }));
	return { sessionManager: { getBranch: () => entries } } as never;
}
/** Lo que devuelve la tabla al cerrarse, sin montarla: el editor sólo decide qué se escribe. */
const closes = (result: Partial<ProfilesTableResult> & Pick<ProfilesTableResult, "status">) => async (draft: { catalog: ProfileCatalog; session: string | null }): Promise<ProfilesTableResult> => ({ favorites: [], confirmed: result.status === "saved", ...draft, ...result });

test("contrato de perfiles conserva catálogo, perfil de la sesión, errores y aislamiento por sessionFile", () => {
	const first = "/tmp/omi-profile-view/../profile.json", second = "/tmp/other-profile.json";
	const snapshot = { catalog, rows, session: { explicit: "Cuidadoso", effective: "Cuidadoso" }, work: { selection: null } };
	storeProfileView(first, snapshot);
	storeProfileView(second, { catalog, rows, session: follows, work: { selection: undefined } });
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
	const named = profilesViewLines(theme, { catalog: filled, rows, session: { explicit: "Cuidadoso", effective: "Cuidadoso" }, work: { selection: { name: "Cuidadoso", models: {} } } }, 132).join("\n");
	assert.match(named, /Rápido ★\s+│ Cuidadoso ▸/, "la misma grilla que la tabla, con ★ y ▸"); assert.match(named, /Orquestador\s+│ sonnet-5-5 · medium\s+│ ·/); assert.match(named, /Clasificar\s+│ haiku-5-5/);
	assert.doesNotMatch(named, /\[sonnet|\[·/, "sin cursor: es de sólo lectura");
	assert.match(named, /Enter editar la tabla/); assert.match(named, /Esta sesión\s+Cuidadoso · elegido acá/); assert.match(named, /Predeterminado\s+Rápido · de esta máquina/); assert.match(named, /Trabajo activo\s+Cuidadoso · fijado/);
	const legacy = profilesViewLines(theme, { catalog: { ...catalog, defaultProfile: null }, rows, session: { explicit: undefined, effective: null }, work: { selection: undefined } }, 132).join("\n");
	assert.match(legacy, /Esta sesión\s+ningún perfil\s/); assert.match(legacy, /Predeterminado\s+ningún perfil · de esta máquina/); assert.match(legacy, /\? sin selección guardada · legado/);
	const follow = profilesViewLines(theme, { catalog, rows, session: follows, work: undefined }, 132).join("\n");
	assert.match(follow, /Esta sesión\s+Rápido · el predeterminado/); assert.doesNotMatch(follow, /Trabajo activo/, "sin trabajo no hay una fila que diga que falta");
	const missing = profilesViewLines(theme, { catalog, rows, session: { explicit: "Borrado", effective: "Rápido", missing: "Borrado" }, work: undefined }, 132).join("\n");
	assert.match(missing, /Esta sesión\s+Rápido · el predeterminado/); assert.match(missing, /El perfil elegido acá \(«Borrado»\) ya no existe: elegí otro en la tabla\./);
	const many = profilesViewLines(theme, { catalog: { version: 1, defaultProfile: null, profiles: Array.from({ length: 9 }, (_, index) => ({ name: `P${index + 1}`, models: {} })) }, rows, session: { explicit: "P9", effective: "P9" }, work: undefined }, 80).join("\n");
	assert.match(many, /P9 ▸/, "si no entran todos, se ve el de la sesión"); assert.match(many, /Perfil 9 de 9 · ← → recorrer/);
	assert.match(profilesViewLines(theme, { catalog: { version: 1, defaultProfile: null, profiles: [] }, rows, session: { explicit: undefined, effective: null }, work: undefined }, 132).join("\n"), /Todavía no hay perfiles\./);
	const failed = profilesViewLines(theme, undefined, 132, "lectura local fallida").join("\n");
	assert.match(failed, /No se pudieron leer los perfiles: lectura local fallida\. r vuelve a intentar/);
});

// #122: el estado de la sesión y del trabajo va antes de la grilla, y si no entran todos los perfiles se lee uno completo y se recorren los demás.
const plainTheme = { fg: (_tone: string, value: string) => value, bold: (value: string) => value, style: (value: string) => value, appearance: "dark", getColorMode: () => "truecolor" } as never;
const tonedTheme = { fg: (tone: string, value: string) => `<${tone}>${value}</${tone}>`, bold: (value: string) => value, style: (value: string) => value, appearance: "dark", getColorMode: () => "truecolor" } as never;
const cell = { provider: "anthropic", id: "claude-sonnet-5-5", thinking: "medium" } as const;
const nine: ProfileCatalog = { version: 1, defaultProfile: "P1", profiles: Array.from({ length: 9 }, (_, index) => ({ name: `P${index + 1}`, orchestrator: cell, models: index % 2 ? { classify: { provider: "anthropic", id: "claude-haiku-5-5" } } : {} })) };
const onNine = (effective: string | null = "P9") => ({ catalog: nine, rows, session: { explicit: effective ?? undefined, effective }, work: undefined });
const lowerCase = (value: string) => value.replace(/\s+/g, " ");

test("Perfiles: el perfil efectivo de la sesión y el fijado del trabajo van antes de la grilla, y si difieren lo explica en una línea", () => {
	const two: ProfileCatalog = { ...catalog, profiles: [{ name: "Rápido", orchestrator: cell, models: {} }, catalog.profiles[1]!] };
	const differ = { catalog: two, rows, session: { explicit: "Cuidadoso", effective: "Cuidadoso" }, work: { selection: two.profiles[0]! } };
	for (const width of [132, 80, 40]) {
		const lines = profilesViewLines(plainTheme, differ, width).map(stripTerminalSequences); const at = (re: RegExp) => lines.findIndex((line) => re.test(line));
		const order = [/Esta sesión/, /Trabajo activo/, /Predeterminado/, /△ Difieren/, /│ (Rápido|Cuidadoso)/].map(at);
		assert.ok(order.every((index) => index >= 0), `${width}: ${order}\n${lines.join("\n")}`); assert.deepEqual(order, [...order].sort((a, b) => a - b), `${width}: estado, explicación y recién después la grilla`);
		const shown = lowerCase(lines.join(" ")); assert.match(shown, /Difieren: el trabajo conserva «Rápido», fijado al empezar; esta sesión usa «Cuidadoso» para los trabajos nuevos\./);
		assert.match(shown, /Trabajo activo Rápido · fijado/); assert.match(shown, /Esta sesión Cuidadoso · elegido acá/);
	}
	const same = lowerCase(profilesViewLines(plainTheme, { ...differ, work: { selection: two.profiles[1]! } }, 132).join(" ")); assert.doesNotMatch(same, /Difieren/, "iguales: nada que explicar");
	const none = lowerCase(profilesViewLines(plainTheme, { ...differ, work: { selection: null } }, 132).join(" ")); assert.match(none, /Difieren: el trabajo conserva «ningún perfil»/, "fijar ningún perfil también es distinto de la sesión");
	for (const work of [undefined, { selection: undefined }]) assert.doesNotMatch(lowerCase(profilesViewLines(plainTheme, { ...differ, work }, 132).join(" ")), /Difieren/, "sin trabajo o legado no se inventa una diferencia");
	const colored = profilesViewLines(tonedTheme, differ, 300).join("\n");
	assert.match(colored, /<warning>△ Difieren/);
	assert.doesNotMatch(profilesViewLines(tonedTheme, { ...differ, work: undefined }, 300).join("\n"), /Trabajo activo|no hay un trabajo/, "sin trabajo, la fila no aparece");
	assert.match(profilesViewLines(tonedTheme, { ...differ, work: { selection: undefined } }, 300).join("\n"), /<muted>\? sin selección guardada · legado<\/muted>/, "desconocido");
	assert.match(profilesViewLines(tonedTheme, undefined, 132, "falló").join("\n"), /<error>✗ No se pudieron leer los perfiles: falló\. r vuelve a intentar\.<\/error>/, "un fallo de lectura no se confunde con no tener datos");
	assert.match(profilesViewLines(tonedTheme, undefined, 132).join("\n"), /<muted>… Todavía no hay datos de perfiles para esta sesión\.<\/muted>/);
});

test("Perfiles: si no entran todos, un perfil legible a la vez con ← → para recorrer, y el predeterminado y la herencia se conservan", () => {
	const snapshot = onNine();
	for (const name of ["dark", "light"]) for (const width of [28, 40, 80, 110]) {
		const theme = getThemeByName(name)!;
		for (let focus = 0; focus < 9; focus++) {
			const lines = profilesViewLines(theme, snapshot, width, undefined, focus); assert.ok(lines.every((line) => visibleWidth(line) === width), `${name} ${width} #${focus}`);
			const plain = lines.map(stripTerminalSequences); const header = plain.filter((line) => line.includes("│"));
			assert.equal(header.length, 8, "el encabezado y las siete filas, cada una con una sola columna"); assert.ok(header.every((line) => line.split("│").length === 2), `${width} #${focus}: una sola columna\n${plain.join("\n")}`);
			assert.match(header[0]!, new RegExp(`│ P${focus + 1}\\b`)); assert.match(lowerCase(plain.join(" ")), new RegExp(`Perfil ${focus + 1} de 9`));
			assert.match(header[0]!, focus === 0 ? /P1 ★/ : focus === 8 ? /P9 ▸/ : /P\d/, "las marcas siguen: ★ predeterminado, ▸ esta sesión");
			if (focus > 0 && focus < 8) assert.doesNotMatch(header[0]!, /★|▸/, `${width} #${focus}: un perfil que no es el predeterminado ni el de la sesión no lleva marca`);
			const all = lowerCase(plain.join(" ")); assert.match(all, /← → recorrer/); assert.match(all, /★ predeterminado/); assert.match(all, /▸ esta sesión/); assert.match(all, /· hereda del orquestador/);
		}
	}
	// Legible: a 80 columnas la celda muestra el modelo y su effort enteros, no recortados a una fracción.
	const narrow = profilesViewLines(plainTheme, snapshot, 80, undefined, 2).map(stripTerminalSequences).join("\n"); assert.match(narrow, /Orquestador\s+│ sonnet-5-5 · medium\s/); assert.doesNotMatch(narrow, /…/);
	const fits = { catalog: { ...catalog, profiles: [{ name: "Rápido", orchestrator: cell, models: {} }, catalog.profiles[1]!] }, rows, session: follows, work: undefined };
	for (const width of [132, 80]) { const wide = lowerCase(profilesViewLines(plainTheme, fits, width).map(stripTerminalSequences).join(" ")); assert.doesNotMatch(wide, /Perfil \d+ de \d+|← →/, `${width}: si entran todos, la grilla completa y sin recorrido`); assert.match(wide, /Rápido ★ ▸\s+│ Cuidadoso/); }
});

// #133: sin el harness, Perfiles muestra sólo el Orquestador. Lo guardado en las otras filas no se ve, pero sigue en el catálogo.
test("Perfiles con sólo el Orquestador: una fila, sin herencia que explicar ni trabajo que nombrar", () => {
	const kept: ProfileCatalog = { ...catalog, profiles: [{ name: "Rápido", orchestrator: cell, models: { implement: { provider: "anthropic", id: "claude-haiku-5-5" } } }, catalog.profiles[1]!] };
	const shown = profilesViewLines(plainTheme, { catalog: kept, rows: [ORCHESTRATOR_ROW], session: follows, work: undefined }, 132).map(stripTerminalSequences);
	const grid = shown.filter((line) => line.includes("│"));
	assert.equal(grid.length, 2, `el encabezado y la fila del Orquestador\n${shown.join("\n")}`);
	assert.match(grid[1]!, /Orquestador\s+│ sonnet-5-5 · medium\s+│ ·/);
	const all = lowerCase(shown.join(" "));
	assert.doesNotMatch(all, /haiku|Implementar|hereda del orquestador|Trabajo activo/, "lo de otras filas queda guardado, no a la vista");
	assert.match(all, /★ predeterminado ▸ esta sesión/); assert.match(all, /El Orquestador es el modelo del chat de esta sesión\./);
});

test("profilesFocus: arranca en el perfil de la sesión, ← → lo mueven sin pasarse y la vista corrige un foco que ya no existe", () => {
	assert.equal(profilesFocus(onNine(), undefined), 8, "arranca en el perfil de la sesión"); assert.equal(profilesFocus(onNine("P3"), undefined), 2); assert.equal(profilesFocus(onNine(null), undefined), 0, "sin perfil de sesión, el primero");
	assert.equal(profilesFocus(onNine(), undefined, 1), 8); assert.equal(profilesFocus(onNine(), 3, 1), 4); assert.equal(profilesFocus(onNine(), 3, -1), 2); assert.equal(profilesFocus(onNine(), 0, -1), 0);
	assert.equal(profilesFocus(undefined, 5, 1), 0); assert.equal(profilesFocus({ catalog: { ...catalog, profiles: [] }, rows, session: { explicit: undefined, effective: null }, work: undefined }, 4, 1), 0);
	assert.match(lowerCase(profilesViewLines(plainTheme, onNine(), 80, undefined, 99).join(" ")), /Perfil 9 de 9/, "un foco viejo (el catálogo se achicó) no deja la vista vacía");
	assert.match(lowerCase(profilesViewLines(plainTheme, onNine(), 80, undefined, -4).join(" ")), /Perfil 1 de 9/);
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
