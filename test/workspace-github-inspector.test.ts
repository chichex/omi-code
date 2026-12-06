import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { GithubInspector } from "../src/tui/workspace/github-inspector.ts";
import type { GithubItem, GitSnapshot } from "../src/tui/workspace/data.ts";
import type { IssuePreparationEntry } from "../src/tui/workspace/issue-registry.ts";
import { tempDir } from "./helpers/io.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { githubViewLines } from "../src/tui/workspace/read-views.ts";

test("workspace_detalle de issue escribe en las preparaciones vigentes, no en las que capturó al abrir", async (t) => {
	const root = await tempDir(t);
	const git: GitSnapshot = { root, gitDir: `${root}/.git`, commonDir: `${root}/.git`, mainRoot: root, linked: false, branch: "main", detached: false, changes: [], changeCount: 0, tracking: false, ahead: undefined, behind: undefined };
	const item: GithubItem = { number: 7, title: "Issue", author: "test", labels: [], url: "https://github.com/test/repo/issues/7", updatedAt: "", draft: false, head: "", base: "", review: "" };
	const ctx = { isProjectTrusted: () => true } as unknown as ExtensionContext;
	const opened = new Map<number, IssuePreparationEntry>(); const reloaded = new Map<number, IssuePreparationEntry>();
	let calls = 0;
	// Un refresco local reemplaza el Map y el error mientras el detalle espera disco/GitHub.
	const state = () => ({ ctx, git, github: { issues: { items: [item], selected: 0 }, prs: { items: [], selected: 0 } }, view: "issues" as const, ...(calls++ === 0 ? { preparations: opened, preparationsError: undefined } : { preparations: reloaded, preparationsError: "Registro recargado" }) });
	const inspector = new GithubInspector({ state, active: () => true, gitIdentity: () => "same", changed: () => {}, modalBusy: () => false, signal: new AbortController().signal, offline: true, pi: {} as ExtensionAPI, info: async () => false, onBegin: () => { throw new Error("Cerrar el detalle sin Enter no pide empezar"); }, canBegin: true });
	await inspector.show("issues");
	assert.equal(opened.size, 0, "el Map reemplazado no recibe la preparación");
	assert.deepEqual(reloaded.get(7), { error: "Registro recargado" });
});

// #122: la fila de Issues y PRs le da el ancho al título; número y estado accionable siguen, autor/tipo/worktree van al detalle.
const row = (n: number, title: string, extra: Partial<GithubItem> = {}): GithubItem => ({ number: n, title, author: "ada-lovelace", labels: [], url: `https://github.com/test/repo/issues/${n}`, updatedAt: "", draft: false, head: "", base: "", review: "", ...extra });
function record(phase: "triaged" | "worktree" | "ready"): IssuePreparationEntry {
	const value = { version: 1, commonDir: "/c", phase, source: { body: "", labels: [] }, state: { version: 1, issue: { number: 1, title: "t", url: "" }, triage: { type: "fix", summary: "s", rationale: "r", scope: [], acceptanceCriteria: [], questions: [] }, worktree: "/work/issue-1-worktree", branch: "fix/issue-1", baseRef: "main", baseCommit: "a".repeat(40) } };
	return { record: value as unknown as NonNullable<IssuePreparationEntry["record"]> };
}
interface ViewInput { kind?: "issues" | "prs"; items?: GithubItem[] | undefined; error?: string; selected?: number; preparations?: Map<number, IssuePreparationEntry>; preparationsError?: string; hasGit?: boolean; remoteBusy?: boolean }
function view(name: string, width: number, input: ViewInput = {}): string[] {
	return githubViewLines(getThemeByName(name)!, { kind: input.kind ?? "issues", state: { items: input.items, error: input.error, at: 1000, selected: input.selected ?? 0 }, hasGit: input.hasGit ?? true, remoteBusy: input.remoteBusy ?? false,
		preparations: input.preparations ?? new Map(), preparationsError: input.preparationsError, detailBusy: false, now: 6000 }, width);
}
const plainRows = (lines: string[]) => lines.map(stripTerminalSequences).map((line) => line.trimEnd());
const flatten = (lines: string[]) => plainRows(lines).join(" ").replace(/\s+/g, " ");

test("workspace_issues: cada fila da el ancho al título y dice su estado accionable con símbolo y texto", () => {
	const preparations = new Map<number, IssuePreparationEntry>([[2, record("ready")], [3, record("worktree")], [4, { ...record("ready"), error: "Falta la sesión" }], [5, { error: "No se pudo leer" }]]);
	const items = [1, 2, 3, 4, 5].map((n) => row(n, `TÍTULO_${n} ${"largo ".repeat(8)}`));
	for (const name of ["dark", "light"]) for (const width of [41, 60, 80, 132]) {
		const lines = view(name, width, { items, preparations, selected: 1 }); assert.ok(lines.every((line) => visibleWidth(line) === width), `${name} ${width}`);
		const rows = plainRows(lines).filter((line) => /#\d/.test(line)); assert.equal(rows.length, 5);
		assert.match(rows[0]!, /#1 \S*.*TÍTULO_1/); assert.match(rows[0]!, /· Sin triage/);
		assert.match(rows[1]!, /^ › #2/); assert.match(rows[1]!, /✓ Listo para retomar/);
		assert.match(rows[2]!, /◷ Pendiente/); assert.match(rows[3]!, /△ Revisar/); assert.match(rows[4]!, /\? Registro no disponible/);
		for (const shown of rows) { assert.doesNotMatch(shown, /@ada|\[Fix\]|issue-1-worktree|\[/, "autor, tipo y worktree van al detalle; sin corchetes"); assert.match(shown, /TÍTULO_\d/, "el título siempre se ve"); }
		if (width >= 80) assert.ok(rows.every((shown) => shown.includes("largo largo")), "con ancho, el título se muestra más allá del número");
	}
	// Con el mismo ancho, el título ya no pierde lo que ocupaban tipo, worktree y autor: a 80 columnas entran más de 50 caracteres.
	const plain80 = plainRows(view("dark", 80, { items: [row(1, "x".repeat(120))] })).find((line) => line.includes("#1"))!;
	assert.ok(plain80.match(/x+/)![0].length >= 50, plain80);
});

test("workspace_issues: el color guía pero el estado se lee sin él, y un error no se confunde con un vacío ni se oculta al achicar", () => {
	const toned = { fg: (role: string, value: string) => `<${role}>${value}</${role}>`, bold: (value: string) => value, style: (value: string) => value, getColorMode: () => "truecolor" } as unknown as Theme;
	const preparations = new Map<number, IssuePreparationEntry>([[2, record("ready")], [4, { ...record("ready"), error: "x" }]]);
	const colored = githubViewLines(toned, { kind: "issues", state: { items: [row(1, "A"), row(2, "B"), row(3, "C"), row(4, "D")], error: undefined, at: 1000, selected: 0 }, hasGit: true, remoteBusy: false, preparations, preparationsError: undefined, detailBusy: false, now: 6000 }, 80);
	const find = (needle: string) => colored.find((line) => line.includes(needle))!;
	assert.match(find("Listo para retomar"), /<success>✓ Listo para retomar<\/success>/); assert.match(find("Revisar"), /<warning>△ Revisar<\/warning>/); assert.match(find("Sin triage"), /<dim>· Sin triage<\/dim>/);
	for (const width of [12, 16, 20, 28]) {
		const rows = plainRows(view("dark", width, { items: [row(1, "TÍTULO largo ".repeat(6)), row(2, "B", {}), row(3, "C")], preparations: new Map([[1, { ...record("ready"), error: "x" }], [3, { error: "y" }]]) })).filter((line) => /#\d/.test(line));
		assert.ok(rows[0]!.includes("△"), `${width}: el error del registro sigue visible aunque no entre la etiqueta: ${rows[0]}`); assert.ok(rows[2]!.includes("?"), `${width}: ${rows[2]}`);
		assert.ok(view("dark", width, { items: [row(1, "x")] }).every((line) => visibleWidth(line) === width));
	}
});

test("workspace_PRs: el borrador es un estado y el resto no gasta ancho; el título se corta con puntos suspensivos, no el estado", () => {
	const items = [row(7, "PR_ABIERTO " + "largo ".repeat(40), { draft: false, head: "feature", base: "main" }), row(8, "PR_BORRADOR " + "largo ".repeat(40), { draft: true })];
	for (const name of ["dark", "light"]) for (const width of [41, 80, 132]) {
		const rows = plainRows(view(name, width, { kind: "prs", items })).filter((line) => /#\d/.test(line));
		assert.match(rows[0]!, /#7 PR_ABIERTO/); assert.doesNotMatch(rows[0]!, /Borrador|◷/, "un PR abierto no inventa un estado"); assert.match(rows[1]!, /#8 PR_BORRADOR/); assert.match(rows[1]!, /◷ Borrador$/, "el estado va a la derecha, sin recortarse");
		assert.doesNotMatch(rows.join("\n"), /@ada|\[borrador\]/); assert.ok(rows[0]!.includes("…") && rows[1]!.includes("…"), "el título largo se corta con puntos suspensivos");
	}
});

test("workspace_issues: carga, vacío, sin datos, error y datos desactualizados se distinguen y no se presentan como vigentes", () => {
	const sin = (lines: string[]) => flatten(lines);
	assert.match(sin(view("dark", 80, { items: undefined, remoteBusy: true })), /… Consultando GitHub…/);
	assert.match(sin(view("dark", 80, { items: undefined })), /\? Sin datos\. Pulsá r para actualizar\./);
	assert.match(sin(view("dark", 80, { items: [] })), /· No hay issues abiertos en la última consulta\./);
	assert.match(sin(view("dark", 80, { items: [], kind: "prs" })), /· No hay prs abiertos en la última consulta\./);
	assert.match(sin(view("dark", 80, { items: undefined, error: "gh falló" })), /△ gh falló/);
	assert.match(sin(view("dark", 80, { items: undefined, error: "Offline" })), /△ Offline/, "offline no es un fallo ni un vacío");
	assert.doesNotMatch(sin(view("dark", 80, { items: undefined, error: "gh falló" })), /No hay issues abiertos|datos desactualizados/, "un error sin datos no es una lista vacía ni datos viejos");
	const stale = view("dark", 80, { items: [row(1, "VIEJO")], error: "gh falló" }); const lines = plainRows(stale);
	assert.match(lines.find((line) => line.includes("gh falló"))!, /↻ gh falló · datos desactualizados/); assert.ok(lines.findIndex((line) => line.includes("desactualizados")) < lines.findIndex((line) => line.includes("#1")), "el aviso va antes de las filas");
	assert.match(sin(view("dark", 80, { items: [row(1, "A")], preparationsError: "Registro roto" })), /△ Registro roto/);
	assert.match(sin(view("dark", 80, { items: [row(1, "A")], preparationsError: "Registro roto" })), /\? Registro no disponible/);
	assert.match(sin(view("dark", 80, { hasGit: false })), /No hay un repositorio Git disponible\./);
	const full = Array.from({ length: 100 }, (_, i) => row(i + 1, `t${i}`)); assert.match(sin(view("dark", 80, { items: full })), /Mostrando hasta 100 resultados abiertos\./);
});
