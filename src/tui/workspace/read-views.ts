// Presenters de las vistas de sólo lectura. La selección, carga y navegación viven en el controlador. La pestaña OMI está en omi-view.ts.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ChangedFile, GitSnapshot, GithubItem } from "./data.ts";
import type { IssuePreparationEntry } from "./issue-registry.ts";
import { fileCounts, fit, surface, text } from "./presentation.ts";
import { CHANGE_KINDS, changeKind, mark, SEMANTICS, type Semantic } from "./semantics.ts";

export type GithubView = "issues" | "prs";
export interface GithubListSnapshot { readonly items: readonly GithubItem[] | undefined; readonly error: string | undefined; readonly at: number | undefined; readonly selected: number }
/** `openedFile`: el archivo cuyo diff se abrió. Se guarda aparte porque la lista se refresca y el índice puede apuntar a otro. */
interface ChangesSnapshot { git: GitSnapshot | undefined; gitError: boolean; diff: string | undefined; diffLoading: boolean; selectedFile: number; openedFile?: ChangedFile }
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

const LEGEND = "N nuevo · M modificado · E eliminado · R renombrado · ! conflicto";
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1);
type ChangeRow = { folder: string; count: number } | { file: number };
/** Agrupa por carpeta sin reordenar: un grupo es una racha de archivos contiguos de la misma carpeta, así ↑↓ recorre la lista en el orden de Git y el índice sigue siendo el de `git.changes`. */
function changesLayout(changes: readonly ChangedFile[]): { rows: ChangeRow[]; fileRow: number[]; first: boolean[] } {
	const rows: ChangeRow[] = []; const fileRow: number[] = []; const first: boolean[] = [];
	for (let start = 0, end = 0; start < changes.length; start = end) {
		const dir = dirOf(changes[start]!.path);
		while (end < changes.length && dirOf(changes[end]!.path) === dir) end++;
		rows.push({ folder: dir, count: end - start });
		for (let index = start; index < end; index++) { fileRow[index] = rows.length; first[index] = index === start; rows.push({ file: index }); }
	}
	return { rows, fileRow, first };
}
/** Antes de las filas de la lista: título, controles, leyenda y un espacio, más el aviso de datos desactualizados. Lo usan el presenter y el scroll. */
const listStart = (gitError: boolean): number => 4 + (gitError ? 1 : 0);
/** Una fila de archivo: tipo (letra y, con ancho, texto), nombre y contadores a la derecha. En la carpeta sólo el nombre; fijada en el diff, la ruta completa. */
function changeLine(t: Theme, file: ChangedFile, width: number, selected: boolean, nested: boolean): string {
	const kind = CHANGE_KINDS[changeKind(file.status)]; const wide = width >= 72;
	const counts = fileCounts(t, file, wide ? "sin seguimiento" : "nuevo");
	const path = text(file.path); const name = (nested ? path.slice(path.lastIndexOf("/") + 1) : path) + (file.previousPath ? ` ← ${text(file.previousPath)}` : "");
	const kindText = wide ? `${kind.symbol} ${kind.label.padEnd(10)}` : kind.symbol;
	const head = ` ${selected ? t.fg("accent", "›") : " "} ${nested ? "  " : ""}${t.fg(selected ? "accent" : kind.color, kindText)} `;
	const room = width - visibleWidth(head) - visibleWidth(counts) - 2;
	// Sin lugar para el nombre y los contadores, el nombre manda.
	if (room < 4) return fit(`${head}${selected ? t.fg("accent", name) : name}`, width);
	const shown = fit(name, room);
	return `${head}${selected ? t.fg("accent", shown) : shown}  ${counts}`;
}
function diffFile(snapshot: ChangesSnapshot): ChangedFile | undefined { return snapshot.openedFile ?? snapshot.git?.changes[snapshot.selectedFile]; }
const inDiff = (snapshot: ChangesSnapshot): boolean => snapshot.diffLoading || snapshot.diff !== undefined;
/** Filas que no se desplazan: en el diff, el título, los controles y el archivo que se mira. En la lista, ninguna. */
export function changesPinnedRows(snapshot: ChangesSnapshot): number { return inDiff(snapshot) ? 2 + (diffFile(snapshot) ? 1 : 0) : 0; }
/** El offset de la lista que deja a la vista el archivo seleccionado, con el encabezado de su carpeta si es el primero del grupo. */
export function changesOffset(git: GitSnapshot | undefined, gitError: boolean, selected: number, offset: number, visible: number): number {
	if (!git || selected < 0 || selected >= git.changes.length) return offset;
	const layout = changesLayout(git.changes); const line = listStart(gitError) + layout.fileRow[selected]!;
	const top = selected === 0 ? 0 : layout.first[selected] ? line - 1 : line; const rows = Math.max(1, visible);
	const from = Math.min(offset, top);
	return line >= from + rows ? line - rows + 1 : from;
}

export function changesViewLines(t: Theme, snapshot: ChangesSnapshot, width: number): string[] {
	const { git, gitError, diff, diffLoading, selectedFile } = snapshot;
	const lines: string[] = [t.bold(" Cambios locales")];
	if (inDiff(snapshot)) {
		const file = diffFile(snapshot);
		lines.push(t.fg("dim", " ↑ ↓ PgUp PgDn desplazar · Backspace volver a la lista · Esc chat"), ...(file ? [changeLine(t, file, width, true, false)] : []), "");
		if (diffLoading) lines.push(` ${mark(t, "loading", "Cargando diff…")}`);
		else lines.push(...(diff ?? "").split("\n").map((line) => line.startsWith("+") ? t.fg("success", text(line)) : line.startsWith("-") ? t.fg("error", text(line)) : text(line)));
	} else {
		const files = git?.changes.length ? git : undefined;
		lines.push(t.fg("dim", " ↑ ↓ seleccionar · Enter diff / archivo nuevo · Backspace volver · Esc chat"), ...(files ? [t.fg("dim", ` ${LEGEND}`)] : []), "");
		if (!git) lines.push(` ${mark(t, "na", "No hay un repositorio Git disponible.")}`);
		else {
			if (gitError) lines.push(` ${mark(t, "stale", "Datos Git desactualizados")}`);
			if (!files) lines.push(` ${mark(t, "empty", "No hay cambios locales.")}`);
			else for (const row of changesLayout(files.changes).rows) {
				if ("file" in row) lines.push(changeLine(t, files.changes[row.file]!, width, row.file === selectedFile, true));
				else lines.push(` ${t.bold(text(row.folder || "raíz del repositorio"))} ${t.fg("dim", `· ${row.count} ${row.count === 1 ? "archivo" : "archivos"}`)}`);
			}
			if (git.changeCount > git.changes.length) lines.push(` Mostrando ${git.changes.length} de ${git.changeCount} archivos.`);
		}
	}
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
