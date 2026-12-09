import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { ORCHESTRATOR_ROW, type ProfileCatalog, type ProfileRowDef } from "../src/profiles/catalog.ts";
import { modalHeight } from "../src/tui/workspace/presentation.ts";
import { cellLabel, gridFirst, gridLayout } from "../src/tui/workspace/profiles-grid.ts";
import { OmiProfilesTable, type ProfilesTableResult } from "../src/tui/workspace/profiles-table.ts";

const physical = (provider: string, id: string, extra: Partial<Model<Api>> = {}): Model<Api> => ({ id, name: id, provider, api: "anthropic-messages", baseUrl: "https://example.invalid", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 8192, cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 }, ...extra } as Model<Api>);
const sonnet = physical("anthropic", "claude-sonnet-5-5"), haiku = physical("anthropic", "claude-haiku-5-5"), bridge = physical("claude-bridge", "claude-opus-5-5");
const KEY = { up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", enter: "\r", esc: "\x1b", save: "\x13", del: "\x1b[3~", backspace: "\x7f" };
const catalog: ProfileCatalog = { version: 1, defaultProfile: "Rápido", profiles: [
	{ name: "Rápido", orchestrator: { provider: "anthropic", id: "claude-sonnet-5-5", thinking: "medium" }, models: { classify: { provider: "anthropic", id: "claude-haiku-5-5", thinking: "low" } } },
	{ name: "Cuidadoso", models: {} },
] };
const empty: ProfileCatalog = { version: 1, defaultProfile: null, profiles: [] };

/** Filas de ejemplo: la tabla muestra las que le pasan. Siete, para recorrer la grilla de punta a punta. */
const ROWS: readonly ProfileRowDef[] = [ORCHESTRATOR_ROW, ...([["classify", "Clasificar"], ["explore", "Explorar"], ["plan", "Planificar"], ["implement", "Implementar"], ["verify", "Verificar"], ["reviewLocal", "Review local"]] as const).map(([key, label]) => ({ key, label }))];
function table(initial: ProfileCatalog = catalog, session: string | null = null, models: Model<Api>[] = [sonnet, haiku, bridge], size = { rows: 40 }, choices?: Model<Api>[], profileRows: readonly ProfileRowDef[] = ROWS) {
	const results: ProfilesTableResult[] = []; let redraws = 0;
	const theme = getThemeByName("dark")!;
	const modal = new OmiProfilesTable({ catalog: initial, profileRows, session, models, ...(choices ? { choices } : {}), favorites: ["anthropic/claude-haiku-5-5"], theme: () => theme, rows: () => size.rows, redraw: () => { redraws++; }, done: (result) => { results.push(result); } });
	const screen = (width = 110) => modal.render(width).map(stripTerminalSequences).join("\n");
	const press = (...keys: string[]) => { for (const key of keys) for (const part of key.length > 1 && !key.startsWith("\x1b") ? [...key] : [key]) modal.handleInput(part); };
	return { modal, results, screen, press, size, redraws: () => redraws };
}
/** La celda `[ … ]` bajo el cursor, sin el relleno. */
const cursor = (screen: string) => /\[([^\]\n]*)\]/.exec(screen)?.[1]?.trim();

test("tabla de perfiles: filas = orquestador y agentes, columnas = perfiles, con marcas y celda bajo el cursor", () => {
	const { modal, screen, results } = table();
	assert.equal(modal.capturesViewportInput, true);
	const view = screen();
	assert.match(view, /▌ Perfiles de modelos/); assert.match(view, /2 perfiles de esta máquina · sin cambios/);
	const rows = view.split("\n").filter((line) => /│.*│/.test(line.slice(2, -2))).map((line) => line.trim());
	assert.match(view, /Rápido ★ ▸\s+│ Cuidadoso/, "★ predeterminado y ▸ el que usa esta sesión, que sin elegir es el predeterminado");
	for (const label of ["Orquestador", "Clasificar", "Explorar", "Planificar", "Implementar", "Verificar", "Review local"]) assert.ok(view.split("\n").some((line) => new RegExp(`^\\S?\\s+${label}\\s+│`).test(line)), `${label}\n${view}`);
	assert.match(view, /Orquestador\s+│\[sonnet-5-5 · medium\s*\]│ ·/, "el cursor arranca en el orquestador del perfil de la sesión; lo vacío se ve como ·");
	assert.match(view, /Clasificar\s+│ haiku-5-5 · low/);
	assert.match(view, /Celda: Rápido › Orquestador · anthropic\/claude-sonnet-5-5 · medium/, "debajo va la identidad completa, con proveedor");
	assert.match(view, /· hereda del orquestador\s+★ predeterminado\s+▸ esta sesión/);
	assert.match(view, /Enter modelo y effort.*Supr vaciar/); assert.match(view, /n nuevo · e renombrar · x eliminar · d predeterminado · u usar en esta sesión/); assert.match(view, /Ctrl\+S guardar · Esc cerrar/);
	assert.ok(rows.length >= 8);
	assert.equal(results.length, 0);
});

test("tabla de perfiles: se mueve con flechas, no se sale de la grilla y explica qué hereda una celda vacía", () => {
	const { screen, press } = table();
	press(KEY.up, KEY.left); assert.equal(cursor(screen()), "sonnet-5-5 · medium", "arriba y a la izquierda del borde no se mueve");
	press(KEY.down, KEY.down); assert.match(screen(), /Celda: Rápido › Explorar · hereda del orquestador \(anthropic\/claude-sonnet-5-5 · medium\)/);
	press(KEY.right); assert.match(screen(), /Celda: Cuidadoso › Explorar · vacío: usa el modelo del chat/, "sin orquestador, lo vacío cae al modelo del chat");
	press(KEY.right, ...Array(9).fill(KEY.down)); assert.match(screen(), /Celda: Cuidadoso › Review local/, "abajo y a la derecha del borde no se mueve");
});

test("tabla de perfiles: Enter abre el selector, que deja modelo y effort en la celda; nada se escribe hasta Ctrl+S", () => {
	const { screen, press, results } = table();
	press(KEY.right, KEY.down, KEY.down, KEY.down, KEY.enter);
	assert.match(screen(), /▌ Planificar · Cuidadoso/, "el selector dice qué celda se está eligiendo");
	press("haiku", KEY.enter);
	assert.match(screen(), /Queda en la celda\. Ctrl\+S en la tabla guarda el perfil\./); assert.match(screen(), /Enter usar en la celda/);
	press(KEY.enter);
	assert.equal(cursor(screen()), "haiku-5-5 · medium", "una celda nueva arranca con un effort explícito");
	assert.match(screen(), /● sin guardar/); assert.match(screen(), /Esc descartar/);
	assert.equal(results.length, 0, "elegir un modelo no cierra ni guarda");
	// Esc dentro del selector vuelve a la tabla sin tocar la celda ni descartar el borrador.
	press(KEY.enter, KEY.esc); assert.equal(cursor(screen()), "haiku-5-5 · medium"); assert.equal(results.length, 0);
	press(KEY.save);
	assert.equal(results.length, 1); assert.equal(results[0]!.status, "saved");
	assert.deepEqual(results[0]!.catalog.profiles[1], { name: "Cuidadoso", models: { plan: { provider: "anthropic", id: "claude-haiku-5-5", thinking: "medium" } } });
	assert.deepEqual(catalog.profiles[1], { name: "Cuidadoso", models: {} }, "el borrador no muta el catálogo recibido");
	assert.deepEqual(results[0]!.favorites, ["anthropic/claude-haiku-5-5"], "los favoritos del selector vuelven con el resultado");
	press(KEY.save, KEY.esc, "n"); assert.equal(results.length, 1, "una tabla cerrada no responde más");
});

test("tabla de perfiles: Supr y Backspace vacían la celda, también la del orquestador", () => {
	const { screen, press, results } = table();
	press(KEY.del); assert.equal(cursor(screen()), "·");
	press(KEY.down, KEY.backspace); assert.equal(cursor(screen()), "·");
	press(KEY.save);
	assert.deepEqual(results[0]!.catalog.profiles[0], { name: "Rápido", models: {} });
});

test("tabla de perfiles: n crea, e renombra arrastrando ★ y sesión, y un nombre inválido no entra", () => {
	const { screen, press, results } = table(catalog, "Rápido");
	press("n"); assert.match(screen(), /Nombre del perfil nuevo:/); assert.match(screen(), /Enter confirmar · Esc volver a la tabla/);
	press("Rápido", KEY.enter); assert.match(screen(), /Ya hay un perfil con ese nombre/, "el error deja seguir escribiendo");
	press(KEY.esc); assert.doesNotMatch(screen(), /Nombre del perfil nuevo/); assert.equal(results.length, 0, "Esc en el nombre vuelve a la tabla, no la cierra");
	press("n", "Barato", KEY.enter);
	assert.match(screen(), /3 perfiles de esta máquina · ● sin guardar/); assert.match(screen(), /Celda: Barato › Orquestador/, "el cursor queda en el perfil nuevo");
	press(KEY.left, KEY.left, "e"); assert.match(screen(), /Nuevo nombre de «Rápido»:/);
	press(...Array(6).fill(KEY.backspace), "Veloz", KEY.enter);
	assert.match(screen(), /Veloz ★ ▸/);
	press(KEY.save);
	assert.equal(results[0]!.catalog.defaultProfile, "Veloz"); assert.equal(results[0]!.session, "Veloz", "la sesión sigue al perfil renombrado");
	assert.deepEqual(results[0]!.catalog.profiles.map((profile) => profile.name), ["Veloz", "Cuidadoso", "Barato"]);
});

test("tabla de perfiles: x pide confirmar con otra x; d y u marcan y desmarcan", () => {
	const { screen, press, results } = table(catalog, "Rápido");
	press("x"); assert.match(screen(), /x de nuevo elimina «Rápido»/); assert.match(screen(), /2 perfiles/);
	press(KEY.down, "x"); assert.match(screen(), /2 perfiles/, "otra tecla en el medio desarma la confirmación");
	press("x"); assert.match(screen(), /1 perfil de esta máquina/); assert.doesNotMatch(screen(), /Rápido/);
	assert.doesNotMatch(screen(), /[★▸]\s+│|Cuidadoso [★▸]/, "eliminar el predeterminado y el de la sesión no elige otro por la persona");
	press("d"); assert.match(screen(), /Cuidadoso ★ ▸/, "sin elección propia, la sesión sigue al predeterminado");
	press("d"); assert.doesNotMatch(screen(), /Cuidadoso ★/);
	press("u"); assert.match(screen(), /Cuidadoso ▸/);
	press(KEY.save);
	assert.deepEqual(results[0], { status: "saved", catalog: { version: 1, defaultProfile: null, profiles: [{ name: "Cuidadoso", models: {} }] }, session: "Cuidadoso", favorites: ["anthropic/claude-haiku-5-5"], confirmed: true });
});

test("tabla de perfiles: Esc sin cambios cierra; con cambios pide otra pulsación y descarta todo", () => {
	const clean = table(); clean.press(KEY.esc);
	assert.deepEqual(clean.results.map((result) => [result.status, result.confirmed]), [["unchanged", false]]);
	const saveClean = table(); saveClean.press(KEY.save);
	assert.deepEqual(saveClean.results.map((result) => [result.status, result.confirmed]), [["unchanged", true]], "Ctrl+S sin cambios no escribe, pero es pedir que valga lo que se ve");
	const dirty = table(); dirty.press("u", KEY.esc);
	assert.equal(dirty.results.length, 0); assert.match(dirty.screen(), /Hay cambios sin guardar: Esc de nuevo los descarta, Ctrl\+S los guarda\./);
	dirty.press(KEY.down, KEY.esc); assert.equal(dirty.results.length, 0, "otra tecla en el medio desarma el descarte");
	dirty.press(KEY.esc);
	assert.deepEqual(dirty.results, [{ status: "cancelled", catalog, session: null, favorites: ["anthropic/claude-haiku-5-5"], confirmed: false }], "descartar devuelve lo que había, no el borrador");
});

test("tabla de perfiles: sin perfiles guía a crear el primero, que queda predeterminado", () => {
	const { screen, press, results } = table(empty);
	assert.match(screen(), /Todavía no hay perfiles\./); assert.match(screen(), /n crea el primer perfil/);
	press(KEY.enter); assert.match(screen(), /Creá un perfil con n antes de asignar modelos\./);
	press("x"); assert.match(screen(), /Todavía no hay perfiles: n crea el primero\./);
	press("n", "Rápido", KEY.enter); assert.match(screen(), /Rápido ★ ▸/);
	press(KEY.save); assert.equal(results[0]!.catalog.defaultProfile, "Rápido"); assert.equal(results[0]!.session, null, "sin u, la sesión sigue al predeterminado");
});

test("tabla de perfiles: avisa un modelo que ya no está, también en las celdas que lo heredan", () => {
	const gone: ProfileCatalog = { version: 1, defaultProfile: "A", profiles: [{ name: "A", orchestrator: { provider: "retirado", id: "viejo" }, models: { reviewLocal: { provider: "claude-bridge", id: "claude-opus-5-5" } } }] };
	const { screen, press } = table(gone);
	assert.match(screen(), /Ese modelo no está disponible en esta máquina/);
	press(KEY.down); assert.match(screen(), /Clasificar · hereda del orquestador \(retirado\/viejo\)/); assert.match(screen(), /no está disponible en esta máquina/, "una celda vacía hereda también el problema");
	const lost = table(catalog, "Borrado");
	assert.match(lost.screen(), /El perfil elegido para esta sesión \(«Borrado»\) ya no existe: elegí otro con u\./); assert.doesNotMatch(lost.screen(), /▸\s+│|▸ +│/, "ninguna columna figura como la de la sesión");
	lost.press(KEY.right, "u", KEY.save); assert.equal(lost.results[0]!.session, "Cuidadoso");
	const none = table(catalog, null, []); none.press(KEY.enter);
	assert.match(none.screen(), /No hay modelos disponibles en esta máquina\. Usá \/login\./);
});

test("tabla de perfiles: con modelos restringidos en la sesión, el selector ofrece sólo esos sin dar por perdidos los demás", () => {
	const { screen, press, results } = table(catalog, null, [sonnet, haiku, bridge], { rows: 40 }, [haiku]);
	assert.doesNotMatch(screen(), /no está disponible/, "el orquestador (sonnet) está fuera del scope pero sigue en la máquina");
	press(KEY.right, KEY.enter);
	const list = screen(); assert.match(list, /haiku/i); assert.doesNotMatch(list, /sonnet|opus/i, "sólo lo que la sesión habilitó");
	press(KEY.enter, KEY.enter, KEY.save);
	assert.deepEqual(results[0]!.catalog.profiles[1]!.orchestrator, { provider: "anthropic", id: "claude-haiku-5-5", thinking: "medium" });
	// Una restricción que no deja nada elegible sigue siendo una restricción: no se abre el catálogo entero.
	const none = table(catalog, null, [sonnet, haiku, bridge], { rows: 40 }, []); none.press(KEY.right, KEY.enter);
	assert.match(none.screen().replace(/\s+/g, " "), /Ninguno de los modelos habilitados en esta sesión \(--models\) está disponible/);
	assert.doesNotMatch(none.screen(), /Elegir|haiku-5-5 ·.*\n.*opus/i);
	none.press(KEY.save); assert.deepEqual(none.results.map((result) => result.status), ["unchanged"], "no se abrió ningún selector: Ctrl+S llega a la tabla");
});

test("tabla de perfiles: un orquestador que no está en la máquina avisa qué pasa con el chat y con las filas que lo heredan", () => {
	const gone: ProfileCatalog = { version: 1, defaultProfile: "Ido", profiles: [{ name: "Ido", orchestrator: { provider: "nadie", id: "fantasma" }, models: {} }] };
	const { screen, press } = table(gone);
	assert.match(screen().replace(/\s+/g, " "), /no está disponible en esta máquina: el chat no lo toma y las filas que lo heredan se frenan/);
	press(KEY.down);
	assert.match(screen().replace(/\s+/g, " "), /no está disponible en esta máquina: el flujo se frena al llegar a este agente/);
	// #133: con sólo el Orquestador no hay filas que se frenen.
	const alone = table(gone, null, undefined, undefined, undefined, [ORCHESTRATOR_ROW]).screen().replace(/\s+/g, " ");
	assert.match(alone, /no está disponible en esta máquina: el chat no lo toma\./); assert.doesNotMatch(alone, /filas|agente/);
});

test("tabla de perfiles: con muchos perfiles se desplaza de costado y siempre entra en el modal", () => {
	const many: ProfileCatalog = { version: 1, defaultProfile: "P1", profiles: Array.from({ length: 7 }, (_, index) => ({ name: `P${index + 1}`, models: {} })) };
	const { modal, screen, press, size } = table(many);
	assert.match(screen(100), /7 perfiles de esta máquina · perfiles 1–3 de 7/);
	press(...Array(6).fill(KEY.right));
	assert.match(screen(100), /perfiles 5–7 de 7/); assert.match(screen(100), /Celda: P7 › Orquestador/); assert.doesNotMatch(screen(100), /│ P4 /);
	for (size.rows of [12, 16, 24, 40]) for (const width of [40, 60, 80, 124]) {
		const lines = modal.render(width);
		assert.ok(lines.length <= modalHeight(size.rows), `${width}x${size.rows}: ${lines.length}`);
		assert.ok(lines.every((line) => visibleWidth(line) === width), `${width}x${size.rows}`);
		assert.match(lines.map(stripTerminalSequences).join("\n"), /\[·\s*\]/, `${width}x${size.rows}: la celda del cursor no se pierde al recortar`);
	}
	size.rows = 12; assert.match(screen(40), /Ctrl\+S guardar · Esc cerrar/, "bajo y angosto: el pie se reduce a guardar y salir en vez de tapar la grilla");
	size.rows = 40; assert.match(screen(60).replace(/[│\s]+/g, " "), /d predeterminado · u usar en esta sesión · Ctrl\+S guardar/, "angosto pero alto: el pie completo se envuelve");
});

test("grilla de perfiles: etiqueta corta de una celda, ancho de columna y ventana visible", () => {
	assert.equal(cellLabel(undefined), "·");
	assert.equal(cellLabel({ provider: "anthropic", id: "claude-sonnet-5-5", thinking: "high" }), "sonnet-5-5 · high");
	assert.equal(cellLabel({ provider: "openrouter", id: "anthropic/claude-opus-5-5" }), "opus-5-5", "sólo el último segmento, sin el prefijo de la familia");
	assert.equal(cellLabel({ provider: "openai", id: "gpt-6.1-sol" }), "gpt-6.1-sol");
	assert.deepEqual(gridLayout(catalog, 106, ROWS), { column: 19, visible: 2 }, "la columna se ajusta a la celda más ancha y no muestra más perfiles de los que hay");
	assert.equal(gridLayout(catalog, 30, ROWS).visible, 1, "angosto: siempre se ve al menos un perfil");
	assert.equal(gridFirst(0, 5, 3, 7), 3); assert.equal(gridFirst(3, 1, 3, 7), 1); assert.equal(gridFirst(4, 4, 3, 5), 2, "no deja columnas vacías al final");
});

// #133: con sólo el Orquestador, la tabla muestra esa fila. Lo elegido en las otras filas sigue en el catálogo al guardar.
test("tabla de perfiles con sólo el Orquestador: una fila, y guardar conserva las demás claves", () => {
	const { screen, press, results } = table(catalog, null, [sonnet, haiku, bridge], { rows: 40 }, undefined, [ORCHESTRATOR_ROW]);
	const view = screen();
	assert.match(view, /Orquestador\s+│\[sonnet-5-5 · medium\s*\]│ ·/);
	for (const label of ["Clasificar", "Explorar", "Implementar", "Review local", "hereda del orquestador"]) assert.doesNotMatch(view, new RegExp(label), label);
	assert.match(view, /· usa el modelo del chat\s+★ predeterminado\s+▸ esta sesión/, "la leyenda explica la celda vacía");
	// ↓ no sale de la única fila: Supr vacía el Orquestador de Rápido, no otra celda.
	press(KEY.down, KEY.del, KEY.save);
	assert.equal(results.length, 1);
	assert.deepEqual(results[0]!.catalog.profiles[0], { name: "Rápido", models: { classify: { provider: "anthropic", id: "claude-haiku-5-5", thinking: "low" } } }, "la fila oculta queda como estaba");
});
