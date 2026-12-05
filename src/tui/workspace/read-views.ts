// Presenters de las vistas de sólo lectura. La selección, carga y navegación viven en el controlador. La pestaña OMI está en omi-view.ts.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { GitSnapshot, GithubItem } from "./data.ts";
import type { IssuePreparationEntry } from "./issue-registry.ts";
import { changedFileLine, fit, surface, text } from "./presentation.ts";
import { mark, SEMANTICS, type Semantic } from "./semantics.ts";

export type GithubView = "issues" | "prs";
export interface GithubListSnapshot { readonly items: readonly GithubItem[] | undefined; readonly error: string | undefined; readonly at: number | undefined; readonly selected: number }
interface ChangesSnapshot { git: GitSnapshot | undefined; gitError: boolean; diff: string | undefined; diffLoading: boolean; selectedFile: number }
interface GithubSnapshot {
	kind: GithubView;
	state: GithubListSnapshot;
	hasGit: boolean;
	remoteBusy: boolean;
	preparations: ReadonlyMap<number, IssuePreparationEntry>;
	preparationsError: string | undefined;
	detailBusy: boolean;
	now: number;
}
export const age = (at: number | undefined, now: number): string => at === undefined ? "sin datos" : `hace ${Math.max(0, Math.floor((now - at) / 1000))}s`;

export function changesViewLines(t: Theme, snapshot: ChangesSnapshot, width: number): string[] {
	const { git, gitError, diff, diffLoading, selectedFile } = snapshot;
	const lines = [t.bold(" Cambios locales"), t.fg("dim", " ↑ ↓ seleccionar · Enter diff / archivo nuevo · Backspace volver · Esc chat"), ""];
	if (diffLoading) lines.push(" Cargando diff…");
	else if (diff !== undefined) lines.push(...diff.split("\n").map((line) => line.startsWith("+") ? t.fg("success", text(line)) : line.startsWith("-") ? t.fg("error", text(line)) : text(line)));
	else if (!git) lines.push(" No hay un repositorio Git disponible.");
	else { if (gitError) lines.push(t.fg("warning", " Datos Git desactualizados")); if (!git.changes.length) lines.push(" No hay cambios locales."); git.changes.forEach((file, index) => lines.push(changedFileLine(t, file, width, index === selectedFile))); if (git.changeCount > git.changes.length) lines.push(` Mostrando ${git.changes.length} de ${git.changeCount} archivos.`); }
	return lines.map((line) => surface(t, line, width));
}

/** Estado accionable de un issue según su registro local. El tipo, el worktree y el autor están en el detalle (Enter), no en la fila. */
function issueStatus(saved: IssuePreparationEntry | undefined, preparationsError: string | undefined): readonly [Semantic, string] {
	if (saved?.record) return saved.error ? ["attention", "Revisar"] : saved.record.phase === "ready" ? ["ok", "Listo para retomar"] : ["waiting", "Pendiente"];
	return saved?.error || preparationsError ? ["unknown", "Registro no disponible"] : ["empty", "Sin triage"];
}
const MIN_TITLE = 8;
/** Número y título a la izquierda, el estado a la derecha. El título se corta con …; el estado nunca: si no entra la etiqueta, queda su símbolo. */
function listRow(t: Theme, selected: boolean, number: number, title: string, status: readonly [Semantic, string] | undefined, width: number): string {
	const prefix = ` ${selected ? "›" : " "} #${number} `; const paint = (value: string) => selected ? t.fg("accent", value) : value;
	if (!status) return paint(fit(`${prefix}${text(title)}`, width));
	let shown = mark(t, status[0], status[1]);
	if (width - visibleWidth(prefix) - visibleWidth(shown) - 2 < MIN_TITLE) shown = t.fg(SEMANTICS[status[0]].color, SEMANTICS[status[0]].symbol);
	const room = width - visibleWidth(prefix) - visibleWidth(shown) - 2;
	if (room < 1) return fit(`${paint(prefix)}${shown}`, width);
	return `${paint(fit(`${prefix}${text(title)}`, visibleWidth(prefix) + room))}  ${shown}`;
}

export function githubViewLines(t: Theme, snapshot: GithubSnapshot, width: number): string[] {
	const { kind, state, hasGit, remoteBusy, preparations, preparationsError, detailBusy, now } = snapshot;
	const name = kind === "issues" ? "Issues" : "PRs";
	const lines = [t.bold(` ${name} abiertos`), t.fg("dim", " ↑ ↓ seleccionar · Enter detalle · r actualizar · Esc chat"), t.fg("dim", ` Todo el repositorio · ${age(state.at, now)}`), ""];
	// Un error con datos previos los marca como desactualizados; sin datos, es un aviso, no una lista vacía.
	if (state.error) lines.push(t.fg(SEMANTICS[state.items ? "stale" : "attention"].color, ` ${SEMANTICS[state.items ? "stale" : "attention"].symbol} ${state.error}${state.items ? " · datos desactualizados" : ""}`));
	if (kind === "issues" && preparationsError) lines.push(` ${mark(t, "attention", preparationsError)}`);
	if (!hasGit) lines.push(` ${mark(t, "na", "No hay un repositorio Git disponible.")}`);
	else if (!state.items && !state.error) lines.push(` ${remoteBusy ? mark(t, "loading", "Consultando GitHub…") : mark(t, "unknown", "Sin datos. Pulsá r para actualizar.")}`);
	else if (state.items?.length === 0) lines.push(` ${mark(t, "empty", `No hay ${name.toLowerCase()} abiertos en la última consulta.`)}`);
	for (const [index, item] of (state.items ?? []).entries()) {
		const status = kind === "issues" ? issueStatus(preparations.get(item.number), preparationsError) : item.draft ? ["waiting", "Borrador"] as const : undefined;
		lines.push(listRow(t, index === state.selected, item.number, item.title, status, width));
	}
	if (state.items?.length === 100) lines.push(t.fg("dim", " Mostrando hasta 100 resultados abiertos."));
	if (detailBusy) lines.push(t.fg("muted", " Cargando detalle…"));
	return lines.map((line) => surface(t, line, width));
}
