import assert from "node:assert/strict";
import { test } from "node:test";
import { Container, stripTerminalSequences, Text, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { PaintedDocument, ReadView } from "../src/tui/workspace/components.ts";
import type { ChangedFile, GitSnapshot } from "../src/tui/workspace/data.ts";
import { changesOffset, changesPinnedRows, changesViewLines } from "../src/tui/workspace/read-views.ts";
import { CHANGE_KINDS, changeKind, type ChangeKind } from "../src/tui/workspace/semantics.ts";

const theme = getThemeByName("dark")!;

// Pi 1.7.0 cachea el render de un Container: rellenar sobre ese arreglo lo ensuciaba para el frame siguiente.
test("workspace_el relleno del transcript sigue al alto disponible sin ensuciar el render cacheado de Pi", () => {
	const document = new Container();
	document.addChild(new Text("uno", 0, 0));
	let minimum = 6;
	const painted = new PaintedDocument(document, () => theme, () => minimum);
	assert.equal(painted.render(40).length, 6);
	minimum = 2;
	const lines = painted.render(40);
	assert.equal(lines.length, 2, "el dock creció: el relleno se achica");
	assert.equal(stripTerminalSequences(lines[0]!).trim(), "uno");
	assert.equal(document.render(40).length, 1, "el documento de Pi no recibe el relleno");
});

// #122 · Cambios: carpetas, tipo de cambio con letra y texto, y el archivo siempre a la vista en su diff.
type ChangesInput = Parameters<typeof changesViewLines>[1];
const gitOf = (changes: ChangedFile[]): GitSnapshot => ({ root: "/repo", gitDir: "/repo/.git", commonDir: "/repo/.git", mainRoot: "/repo", linked: false, branch: "main", detached: false, changes, changeCount: changes.length, tracking: false, ahead: undefined, behind: undefined });
const FILES: ChangedFile[] = [
	{ status: " D", path: "README.md", lines: { added: 0, removed: 3 } },
	{ status: "??", path: "docs/new-guide.md" },
	{ status: " M", path: "src/a.ts", lines: { added: 2, removed: 1 } },
	{ status: "M ", path: "src/b.ts", lines: { added: 1, removed: 0 } },
	{ status: "UU", path: "src/conflict.ts" },
	{ status: "R ", path: "src/new-name.ts", previousPath: "src/old-name.ts", lines: { added: 0, removed: 0 } },
];
const base = (changes: ChangedFile[] = FILES): ChangesInput => ({ git: gitOf(changes), gitError: false, diff: undefined, diffLoading: false, selectedFile: 0 });
const plainChanges = (name: string, input: ChangesInput, width: number): string[] => changesViewLines(getThemeByName(name)!, input, width).map(stripTerminalSequences).map((line) => line.trimEnd());

test("workspace_Cambios agrupa por carpeta y dice nuevo, modificado, eliminado, renombrado o conflicto con letra y texto", () => {
	for (const name of ["dark", "light"]) for (const width of [132, 80, 40]) {
		const raw = changesViewLines(getThemeByName(name)!, base(), width); assert.ok(raw.every((line) => visibleWidth(line) === width), `${name} ${width}`);
		const rows = plainChanges(name, base(), width), wide = width >= 72, shown = rows.join("\n");
		const order = [" raíz del repositorio · 1 archivo", " docs/ · 1 archivo", " src/ · 4 archivos"].map((header) => rows.indexOf(header));
		assert.ok(order.every((index) => index >= 0), `${width}: carpetas · ${order}\n${shown}`); assert.deepEqual(order, [...order].sort((a, b) => a - b));
		const row = (re: RegExp) => assert.ok(rows.some((line) => re.test(line.replace("›", " "))), `${width}: ${re}\n${shown}`);
		row(wide ? /^\s+E eliminado\s+README\.md\s+\+0 −3$/ : /^\s+E\s+README\.md\s+\+0 −3$/);
		row(wide ? /^\s+N nuevo\s+new-guide\.md\s+sin seguimiento$/ : /^\s+N\s+new-guide\.md\s+nuevo$/);
		row(wide ? /^\s+M modificado\s+a\.ts\s+\+2 −1$/ : /^\s+M\s+a\.ts\s+\+2 −1$/);
		row(wide ? /^\s+M modificado\s+b\.ts\s+\+1 −0$/ : /^\s+M\s+b\.ts\s+\+1 −0$/);
		row(wide ? /^\s+! conflicto\s+conflict\.ts\s+—$/ : /^\s+!\s+conflict\.ts\s+—$/);
		row(wide ? /^\s+R renombrado\s+new-name\.ts ← src\/old-name\.ts\s+\+0 −0$/ : /^\s+R\s+new-name\.ts/);
		assert.doesNotMatch(shown, /src\/a\.ts|src\/b\.ts|docs\/new-guide/, "con la carpeta arriba, la fila lleva sólo el nombre");
		const legend = rows.find((line) => line.startsWith(" N nuevo · M modificado"))!; assert.ok(legend, "la leyenda de letras");
		if (wide) for (const item of ["E eliminado", "R renombrado", "! conflicto"]) assert.ok(legend.includes(item), item);
		for (let selected = 0; selected < FILES.length; selected++) {
			const marked = plainChanges(name, { ...base(), selectedFile: selected }, width).filter((line) => line.includes("›"));
			assert.equal(marked.length, 1, `${width} #${selected}`); assert.ok(marked[0]!.includes(FILES[selected]!.path.split("/").at(-1)!), marked[0]);
		}
	}
});

test("workspace_Cambios mantiene el orden de Git: una carpeta que reaparece vuelve a tener su encabezado y ↑↓ no salta", () => {
	const changes: ChangedFile[] = [{ status: " M", path: "a/x.ts" }, { status: " M", path: "a/b/y.ts" }, { status: " M", path: "a/z.ts" }];
	const rows = plainChanges("dark", base(changes), 80).filter((line) => /^ \S.*· \d+ archivo/.test(line));
	assert.deepEqual(rows, [" a/ · 1 archivo", " a/b/ · 1 archivo", " a/ · 1 archivo"]);
	for (let selected = 0; selected < 3; selected++) {
		const marked = plainChanges("dark", { ...base(changes), selectedFile: selected }, 80).filter((line) => line.includes("›"));
		assert.equal(marked.length, 1); assert.ok(marked[0]!.includes(["x.ts", "y.ts", "z.ts"][selected]!));
	}
});

test("workspace_Cambios: sin cambios, datos desactualizados, sin Git y más archivos de los mostrados se distinguen y no se ocultan", () => {
	const text = (input: ChangesInput, width = 80) => plainChanges("dark", input, width).join("\n");
	assert.match(text(base([])), /· No hay cambios locales\./); assert.doesNotMatch(text(base([])), /\bN nuevo ·/, "sin archivos no hay leyenda");
	assert.match(text({ ...base(), gitError: true }), /↻ Datos Git desactualizados/);
	assert.match(text({ ...base(), git: undefined }), /– No hay un repositorio Git disponible\./);
	const many = { ...gitOf(FILES), changeCount: 140 }; assert.match(text({ ...base(), git: many }), /Mostrando 6 de 140 archivos\./);
	for (const width of [28, 40]) assert.ok(changesViewLines(getThemeByName("light")!, { ...base(), gitError: true }, width).every((line) => visibleWidth(line) === width));
});

const LONG_DIFF = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", ...Array.from({ length: 60 }, (_, i) => i % 2 ? `+añadida ${i}` : `-quitada ${i}`)].join("\n");
const diffInput = (extra: Partial<ChangesInput> = {}): ChangesInput => ({ ...base(), selectedFile: 2, diff: LONG_DIFF, openedFile: FILES[2]!, ...extra });

test("workspace_Cambios fija título, controles y archivo mientras se recorre el diff, con los marcadores + y −", () => {
	for (const name of ["dark", "light"]) {
		const theme = getThemeByName(name)!; const input = diffInput();
		assert.equal(changesPinnedRows(input), 3); assert.equal(changesPinnedRows(base()), 0, "la lista no fija nada");
		const view = new ReadView((width) => changesViewLines(theme, input, width), () => false, () => {}, () => 8, () => changesPinnedRows(input));
		for (const step of [0, 1, 2, 3, 20]) {
			for (let i = 0; i < step; i++) view.handleInput("\x1b[6~");
			const frame = view.render(80).map(stripTerminalSequences).map((line) => line.trimEnd());
			assert.equal(frame.length, 8); assert.ok(frame[0]!.includes("Cambios locales"), frame.join("\n")); assert.ok(frame[1]!.includes("Backspace volver"), frame[1]);
			assert.match(frame[2]!, /^ › M modificado\s+src\/a\.ts\s+\+2 −1$/, "el archivo abierto, con su ruta completa y sus contadores");
		}
		assert.equal(view.render(80).map(stripTerminalSequences).at(-1)!.trimEnd(), "+añadida 59", "el final del diff se alcanza");
		const shown = changesViewLines(theme, input, 80);
		assert.ok(shown.some((line) => line.includes(theme.fg("success", "+añadida 1"))) && shown.some((line) => line.includes(theme.fg("error", "-quitada 0"))), "marcadores + y −");
	}
});

test("workspace_Cambios: el diff nombra el archivo abierto aunque la lista cambie, y cargar o fallar no pierde esa referencia", () => {
	const moved = plainChanges("dark", diffInput({ selectedFile: 0 }), 80).join("\n");
	assert.match(moved, /M modificado\s+src\/a\.ts/); assert.doesNotMatch(moved, /README\.md/, "la lista se refrescó y el índice apunta a otro archivo: el diff sigue siendo el abierto");
	const loading = plainChanges("dark", diffInput({ diff: undefined, diffLoading: true }), 80); assert.equal(changesPinnedRows(diffInput({ diff: undefined, diffLoading: true })), 3);
	assert.ok(loading.some((line) => /… Cargando diff…/.test(line))); assert.ok(loading.some((line) => /M modificado\s+src\/a\.ts/.test(line)));
	const failed = diffInput({ diff: "No se pudo abrir el archivo. Puede haberse eliminado o no tener permisos de lectura." });
	assert.ok(plainChanges("dark", failed, 80).some((line) => /No se pudo abrir el archivo/.test(line))); assert.equal(changesPinnedRows(failed), 3);
	const untracked = diffInput({ openedFile: FILES[1]!, selectedFile: 1, diff: "ARCHIVO NUEVO · docs/new-guide.md\nSólo lectura local\n\ncontenido" });
	assert.ok(plainChanges("dark", untracked, 80).some((line) => /N nuevo\s+docs\/new-guide\.md\s+sin seguimiento/.test(line)));
	const tiny = new ReadView((width) => changesViewLines(getThemeByName("dark")!, diffInput(), width), () => false, () => {}, () => 3, () => 3);
	assert.equal(tiny.render(40).length, 3, "con muy poca altura queda al menos una fila de diff");
});

test("workspace_Cambios mantiene visible el archivo seleccionado y su carpeta al recorrer la lista", () => {
	const git = gitOf(FILES);
	for (const gitError of [false, true]) for (const visible of [3, 5, 8, 18]) {
		let offset = 0; const start = 4 + (gitError ? 1 : 0);
		const lineOf = (index: number): number => { const rows = plainChanges("dark", { ...base(), gitError, selectedFile: index }, 200); return rows.findIndex((line) => line.includes("›")); };
		for (const selected of [0, 1, 2, 3, 4, 5, 4, 3, 2, 1, 0]) {
			offset = changesOffset(git, gitError, selected, offset, visible); const line = lineOf(selected);
			assert.ok(line >= start, "la lista empieza después de los encabezados"); assert.ok(line >= offset && line < offset + visible, `gitError=${gitError} visible=${visible} #${selected}: línea ${line}, offset ${offset}`);
		}
	}
	assert.equal(changesOffset(git, false, 0, 9, 6), 0, "el primer archivo vuelve a mostrar el título");
	assert.equal(changesOffset(git, false, 1, 7, 6), 6, "al subir se ve también el encabezado de su carpeta");
	assert.equal(changesOffset(gitOf([]), false, 0, 3, 6), 3, "sin archivos no mueve nada"); assert.equal(changesOffset(undefined, false, 0, 3, 6), 3);
});

test("workspace_ReadView fija las primeras filas y desplaza el resto sin pasarse", () => {
	const lines = Array.from({ length: 30 }, (_, i) => `l${i}`);
	const make = (height: number, pinned?: () => number) => new ReadView(() => lines, () => false, () => {}, () => height, pinned);
	const plain = (view: ReadView) => view.render(20);
	assert.deepEqual(plain(make(6)), lines.slice(0, 6), "sin fijar, como siempre");
	const pinned = make(6, () => 2); pinned.offset = 5; assert.deepEqual(plain(pinned), ["l0", "l1", "l7", "l8", "l9", "l10"]);
	pinned.offset = 999; assert.deepEqual(plain(pinned), ["l0", "l1", "l26", "l27", "l28", "l29"], "el final se alcanza sin pasarse"); assert.equal(pinned.offset, 24);
	assert.deepEqual(plain(make(4, () => 10)), ["l0", "l1", "l2", "l3"], "fijar más que la altura deja una fila de cuerpo");
	assert.deepEqual(plain(make(6, () => 0)), lines.slice(0, 6));
});

// #122: con filas fijas el cuerpo es más chico; PgDn nunca salta líneas que no se vieron.
test("workspace_ReadView: PgDn y PgUp avanzan a lo sumo lo que mide el cuerpo, sin saltear líneas", () => {
	const lines = Array.from({ length: 30 }, (_, i) => `l${i}`);
	const view = new ReadView(() => lines, () => false, () => {}, () => 8, () => 3);
	const seen = new Set<string>(); let body = view.render(20).slice(3); body.forEach((line) => seen.add(line));
	assert.deepEqual(body, ["l3", "l4", "l5", "l6", "l7"]);
	for (let i = 0; i < 10; i++) { view.handleInput("\x1b[6~"); body = view.render(20).slice(3); body.forEach((line) => seen.add(line)); }
	assert.deepEqual(lines.slice(3).filter((line) => !seen.has(line)), [], "recorriendo con PgDn se ve cada línea del cuerpo");
	view.offset = 0; view.render(20); view.handleInput("\x1b[6~"); assert.deepEqual(view.render(20).slice(3), ["l8", "l9", "l10", "l11", "l12"], "una página de cuerpo (5), no 10");
	view.handleInput("\x1b[5~"); assert.deepEqual(view.render(20).slice(3), ["l3", "l4", "l5", "l6", "l7"]);
	const tall = new ReadView(() => Array.from({ length: 100 }, (_, i) => `l${i}`), () => false, () => {}, () => 40, () => 3);
	tall.render(20); tall.handleInput("\x1b[6~"); assert.equal(tall.offset, 10, "con cuerpo amplio la página sigue siendo de 10 líneas");
});

test("workspace_cada tipo de cambio tiene letra, texto y color propios, también los códigos de dos letras de Git", () => {
	const expected: [string, ChangeKind][] = [["??", "added"], ["A ", "added"], ["AM", "added"], [" M", "modified"], ["M ", "modified"], ["MM", "modified"], [" D", "deleted"], ["D ", "deleted"], ["MD", "deleted"],
		["R ", "renamed"], ["RM", "renamed"], ["C ", "copied"], [" T", "typechange"], ["UU", "conflict"], ["AA", "conflict"], ["DD", "conflict"], ["DU", "conflict"], ["", "unknown"], ["  ", "unknown"], ["!!", "unknown"]];
	for (const [status, kind] of expected) assert.equal(changeKind(status), kind, JSON.stringify(status));
	const kinds = Object.keys(CHANGE_KINDS) as ChangeKind[];
	assert.equal(new Set(kinds.map((kind) => CHANGE_KINDS[kind].symbol)).size, kinds.length, "una letra por tipo"); assert.equal(new Set(kinds.map((kind) => CHANGE_KINDS[kind].label)).size, kinds.length);
	assert.deepEqual(["added", "modified", "deleted", "conflict"].map((kind) => CHANGE_KINDS[kind as ChangeKind].color), ["success", "accent", "error", "warning"]);
});
