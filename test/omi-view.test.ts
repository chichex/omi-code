// Pestaña OMI sin el harness (#133): el proyecto, sus servicios y ambientes, y la entrada a Perfiles. Foundations, lifecycle,
// continuidad y lo que falta configurar se fueron con el harness. Presenter puro.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { omiViewLines, type OmiSnapshot } from "../src/tui/workspace/omi-view.ts";
import { PERMISSIONS, SEMANTICS, mark, permission, type Semantic } from "../src/tui/workspace/semantics.ts";

const theme = { fg: (_role: string, value: string) => value, bold: (value: string) => value, style: (value: string) => value, getColorMode: () => "truecolor" } as unknown as Theme;
const unlinked: OmiSnapshot = { project: undefined, services: [], environments: [], error: undefined, at: 1, now: 3000 };
const render = (snapshot: OmiSnapshot = unlinked, width = 132): string[] => omiViewLines(theme, snapshot, width).map((line) => stripTerminalSequences(line).trimEnd());
/** Lo que se lee de corrido: une las líneas partidas por el ancho. */
const prose = (lines: string[]) => lines.map((line) => line.trim()).filter(Boolean).join(" ");

test("omi_view: el encabezado nombra r, p y Esc; quedan el proyecto, Perfiles y las operaciones, en ese orden", () => {
	const lines = render();
	assert.equal(lines[1], " r actualizar · p perfiles · Esc chat", "sin f: Foundations ya no se abre desde acá");
	const at = (title: string) => lines.findIndex((line) => line.startsWith(` ${title}`));
	const order = ["PROYECTO OMI", "PERFILES", "OPERACIONES OMI"].map(at);
	assert.ok(order.every((index) => index >= 0), order.join()); assert.deepEqual(order, [...order].sort((a, b) => a - b));
	assert.match(prose(lines), /p abre Perfiles: el Orquestador de tu perfil es el modelo del chat\./);
});

test("omi_view: sin harness no hay Foundations, lifecycle, continuidad, detalle técnico ni lo que falta configurar", () => {
	const shown = prose(render());
	for (const gone of ["FALTA CONFIGURAR", "FOUNDATIONS", "LIFECYCLE", "CONTINUIDAD", "DETALLE TÉCNICO", "omi-foundations", "omi-work", "Ship"]) assert.doesNotMatch(shown, new RegExp(gone), gone);
});

test("omi_view: a 80 y 40 columnas el proyecto, cada ambiente con su estado y el error se parten sin cortar", () => {
	const project = "acme-latam/plataforma-de-pagos", service = "facturacion-electronica-api", version = "v2026.11.23-rc.1+build.4521.arm64";
	const error = "No se pudo consultar OMI: la API respondió 503 después de tres intentos seguidos";
	const environments = [{ service, name: "produccion-sudamerica-este-norte", state: "running", version }, { service, name: "stage", state: "failed" }];
	for (const width of [80, 40]) {
		const snapshot: OmiSnapshot = { project, services: [service], environments, error, at: 1, now: 3000 };
		const lines = render(snapshot, width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width), `${width} columnas`);
		const shown = prose(lines);
		for (const value of [project, service, `produccion-sudamerica-este-norte · ${version} · running`, "stage · sin versión · failed", `${error} · datos desactualizados`]) assert.ok(shown.includes(value), `${value} entero a ${width}`);
		const environment = lines.findIndex((line) => line.includes("produccion-sudamerica-este-norte"));
		assert.ok(lines.slice(environment, environment + 3).every((line) => line.startsWith("   ")), "un ambiente partido sigue con la sangría de la lista");
		assert.ok(prose(render(unlinked, width)).includes("Sin proyecto OMI vinculado · opcional. Usá omi init para vincularlo."), `sin vínculo, el aviso entero a ${width}`);
	}
});

// #122: un lenguaje visual común. El color guía, pero cada estado dice su nombre y tiene su propio símbolo.
test("semantics: cada estado tiene símbolo, etiqueta y color propios, y el color nunca es la única señal", () => {
	const kinds = Object.keys(SEMANTICS) as Semantic[];
	for (const needed of ["ok", "running", "waiting", "attention", "blocked", "failed", "stale", "unknown", "empty", "na", "loading"] as const) assert.ok(kinds.includes(needed), needed);
	assert.equal(new Set(kinds.map((kind) => SEMANTICS[kind].symbol)).size, kinds.length, "un símbolo por estado");
	assert.equal(new Set(kinds.map((kind) => SEMANTICS[kind].label)).size, kinds.length, "una etiqueta por estado");
	assert.deepEqual(["ok", "failed", "blocked", "waiting", "stale", "na"].map((kind) => SEMANTICS[kind as Semantic].color), ["success", "error", "error", "warning", "warning", "dim"]);
	const toned = { fg: (role: string, value: string) => `<${role}>${value}</${role}>`, bold: (value: string) => value, style: (value: string) => value } as unknown as Theme;
	for (const kind of kinds) {
		const shown = mark(toned, kind);
		assert.ok(shown.includes(SEMANTICS[kind].symbol) && shown.includes(SEMANTICS[kind].label), `${kind}: símbolo y texto`);
		assert.ok(shown.startsWith(`<${SEMANTICS[kind].color}>`), `${kind}: con su color`);
	}
	assert.match(mark(toned, "stale", "Datos desactualizados"), /Datos desactualizados/, "la etiqueta se puede precisar sin cambiar símbolo ni color");
	assert.deepEqual(Object.keys(PERMISSIONS), ["ask", "auto", "manual", "na"]);
	assert.match(permission(toned, "ask"), /◆ requiere confirmación/); assert.match(permission(toned, "auto"), /▶ automático/);
	assert.match(permission(toned, "manual"), /○ manual/); assert.match(permission(toned, "na"), /– no aplica/);
	assert.equal(new Set(Object.values(PERMISSIONS).map((item) => item.symbol)).size, 4);
	assert.ok(Object.values(PERMISSIONS).every((item) => !kinds.some((kind) => SEMANTICS[kind].symbol === item.symbol && SEMANTICS[kind].label !== item.label && item.symbol !== "–")), "un permiso no reutiliza el símbolo de un estado");
});

test("omi_view: «sin proyecto OMI vinculado» se dice una sola vez y es opcional, no un fallo", () => {
	const toned = { fg: (role: string, value: string) => `<${role}>${value}</${role}>`, bold: (value: string) => value, style: (value: string) => value, getColorMode: () => "truecolor" } as unknown as Theme;
	for (const width of [132, 80, 40]) {
		const plain = render(unlinked, width);
		assert.equal((prose(plain).match(/Sin proyecto OMI vinculado/g) ?? []).length, 1, `una sola vez a ${width}`);
		assert.match(prose(plain), /Sin proyecto OMI vinculado · opcional/);
	}
	const row = omiViewLines(toned, unlinked, 132).find((line) => line.includes("Sin proyecto OMI vinculado"));
	assert.ok(row, "la fila del vínculo"); assert.doesNotMatch(row, /<(warning|error)>/, "opcional: no es advertencia ni error");
	const loading = render({ ...unlinked, at: undefined });
	assert.match(prose(loading), /… Consultando vínculo y ambientes OMI…/); assert.doesNotMatch(prose(loading), /Sin proyecto OMI vinculado/);
	// Consultado a las 0 ms sigue siendo consultado.
	const atZero = render({ ...unlinked, at: 0 });
	assert.equal((prose(atZero).match(/Sin proyecto OMI vinculado/g) ?? []).length, 1, prose(atZero)); assert.doesNotMatch(prose(atZero), /Consultando/);
});
