import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { githubDetail, type InfoDetail } from "../src/tui/workspace/details.ts";
import { GithubInspector } from "../src/tui/workspace/github-inspector.ts";
import type { GithubItem, GitSnapshot } from "../src/tui/workspace/data.ts";
import type { IssuePreparationEntry } from "../src/tui/workspace/issue-registry.ts";
import { tempDir } from "./helpers/io.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { githubViewLines } from "../src/tui/workspace/read-views.ts";

// #122: la fila de Issues y PRs le da el ancho al título; número y estado accionable siguen, autor/tipo/worktree van al detalle.
const row = (n: number, title: string, extra: Partial<GithubItem> = {}): GithubItem => ({ number: n, title, author: "ada-lovelace", labels: [], url: `https://github.com/test/repo/issues/${n}`, updatedAt: "", draft: false, head: "", base: "", review: "", ...extra });
function record(phase: "triaged" | "worktree" | "ready"): IssuePreparationEntry {
	const value = { version: 1, commonDir: "/c", phase, source: { body: "", labels: [] }, state: { version: 1, issue: { number: 1, title: "t", url: "" }, triage: { type: "fix", summary: "s", rationale: "r", scope: [], acceptanceCriteria: [], questions: [] }, worktree: "/work/issue-1-worktree", branch: "fix/issue-1", baseRef: "main", baseCommit: "a".repeat(40) } };
	return { record: value as unknown as NonNullable<IssuePreparationEntry["record"]> };
}
interface ViewInput { kind?: "issues" | "prs"; items?: GithubItem[] | undefined; error?: string; selected?: number; hasGit?: boolean; remoteBusy?: boolean }
function view(name: string, width: number, input: ViewInput = {}): string[] {
	return githubViewLines(getThemeByName(name)!, { kind: input.kind ?? "issues", state: { items: input.items, error: input.error, at: 1000, selected: input.selected ?? 0 }, hasGit: input.hasGit ?? true, remoteBusy: input.remoteBusy ?? false,
		detailBusy: false, now: 6000 }, width);
}
const plainRows = (lines: string[]) => lines.map(stripTerminalSequences).map((line) => line.trimEnd());
const flatten = (lines: string[]) => plainRows(lines).join(" ").replace(/\s+/g, " ");

// #133: sin harness, un issue no tiene estado en la fila: no hay trabajo preparado que retomar ni triage que falte.
test("workspace_issues: cada fila es el número y el título, con todo el ancho y sin estado del harness", () => {
	const items = [1, 2, 3].map((n) => row(n, `TÍTULO_${n} ${"largo ".repeat(8)}`));
	for (const name of ["dark", "light"]) for (const width of [41, 60, 80, 132]) {
		const lines = view(name, width, { items, selected: 1 }); assert.ok(lines.every((line) => visibleWidth(line) === width), `${name} ${width}`);
		const rows = plainRows(lines).filter((line) => /#\d/.test(line)); assert.equal(rows.length, 3);
		assert.match(rows[0]!, /#1 \S*.*TÍTULO_1/); assert.match(rows[1]!, /^ › #2/);
		for (const shown of rows) { assert.doesNotMatch(shown, /@ada|\[|Sin triage|retomar|Pendiente|Revisar|Registro/, "sin autor, corchetes ni estados del harness"); assert.match(shown, /TÍTULO_\d/, "el título siempre se ve"); }
		if (width >= 80) assert.ok(rows.every((shown) => shown.includes("largo largo")), "con ancho, el título se muestra más allá del número");
	}
	const plain80 = plainRows(view("dark", 80, { items: [row(1, "x".repeat(120))] })).find((line) => line.includes("#1"))!;
	assert.ok(plain80.match(/x+/)![0].length >= 70, plain80);
	for (const width of [12, 16, 20, 28]) assert.ok(view("dark", width, { items: [row(1, "x")] }).every((line) => visibleWidth(line) === width));
});

test("workspace_detalle de issue es de sólo lectura: no ofrece iniciar ni retomar, y lo preparado antes se ve como dato", () => {
	const item = row(1, "Arreglar el login");
	const fresh = githubDetail({ kind: "issues", item, saved: undefined, body: "Pasos", staleBody: false });
	const prepared = githubDetail({ kind: "issues", item, saved: record("ready"), body: "Pasos", staleBody: false });
	for (const detail of [fresh, prepared]) {
		assert.equal(detail.options?.confirmLabel, undefined, "sin botón de iniciar ni retomar");
		assert.equal(detail.options?.subtitle, "GitHub · issue · sólo lectura");
		assert.doesNotMatch(JSON.stringify(detail.content), /iniciar trabajo|retomar trabajo|harness|Offline/);
	}
	const shown = JSON.stringify(prepared.content);
	assert.match(shown, /fix\/issue-1/); assert.match(shown, /issue-1-worktree/);
	assert.match(JSON.stringify(githubDetail({ kind: "issues", item, saved: { error: "No se pudo leer" }, body: "", staleBody: false }).content), /Preparación anterior no disponible: No se pudo leer/);
});

test("workspace_detalle de issue: Enter sólo muestra el detalle, aunque se confirme el modal", async (t) => {
	const root = await tempDir(t);
	const git: GitSnapshot = { root, gitDir: `${root}/.git`, commonDir: `${root}/.git`, mainRoot: root, linked: false, branch: "main", detached: false, changes: [], changeCount: 0, tracking: false, ahead: undefined, behind: undefined };
	const item = row(7, "Issue");
	const ctx = { isProjectTrusted: () => true, sessionManager: { getSessionFile: () => { throw new Error("no se busca una sesión para empezar un trabajo"); } } } as unknown as ExtensionContext;
	const shown: InfoDetail[] = [];
	const inspector = new GithubInspector({ state: () => ({ ctx, git, github: { issues: { items: [item], selected: 0 }, prs: { items: [], selected: 0 } }, view: "issues" as const }),
		active: () => true, gitIdentity: () => "same", changed: () => {}, modalBusy: () => false, signal: new AbortController().signal, offline: true, info: async (detail) => { shown.push(detail); return true; } });
	await inspector.show("issues");
	assert.equal(shown.length, 1, "un solo modal, y confirmarlo no abre otro paso");
	assert.equal(shown[0]!.options?.confirmLabel, undefined);
	assert.equal(inspector.busy, false);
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
	assert.match(sin(view("dark", 80, { hasGit: false })), /No hay un repositorio Git disponible\./);
	const full = Array.from({ length: 100 }, (_, i) => row(i + 1, `t${i}`)); assert.match(sin(view("dark", 80, { items: full })), /Mostrando hasta 100 resultados abiertos\./);
});
