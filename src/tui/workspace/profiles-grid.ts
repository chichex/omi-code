// La grilla de perfiles: una columna por perfil y una fila por cada clave que se muestra. Pura: la comparten la tabla
// editable (con cursor) y la subvista Perfiles (sólo lectura). No lee disco ni conoce el borrador.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { profileCell, profileModelKey, type ProfileCatalog, type ProfileCell, type ProfileRowDef } from "../../profiles/catalog.ts";
import { text } from "./presentation.ts";

/** Ancho de la columna de etiquetas, con su margen: el de siempre, o más si una fila lo pide (`pr · breaking_changes`). */
const LABEL = 15;
const labelWidth = (rows: readonly ProfileRowDef[]): number => Math.max(LABEL, ...rows.map((row) => visibleWidth(text(row.label)) + 2));
const MIN_COLUMN = 18, MAX_COLUMN = 30;
export const EMPTY_CELL = "·";
export const DEFAULT_MARK = "★", SESSION_MARK = "▸";

/** Lo que entra en una celda: el id corto y su effort. La identidad completa va en `cellIdentity`. */
export function cellLabel(cell: ProfileCell | undefined): string {
	if (!cell) return EMPTY_CELL;
	const short = cell.id.slice(cell.id.lastIndexOf("/") + 1).replace(/^claude-/, "") || cell.id;
	return text(cell.thinking ? `${short} · ${cell.thinking}` : short);
}
/** Qué quiere decir cada marca. Con sólo el Orquestador no hay qué heredar: la celda vacía usa el modelo del chat. */
export const gridLegend = (rows: readonly ProfileRowDef[]): string =>
	`${EMPTY_CELL} ${rows.length > 1 ? "hereda del orquestador" : "usa el modelo del chat"}   ${DEFAULT_MARK} predeterminado   ${SESSION_MARK} esta sesión`;
export const cellIdentity = (cell: ProfileCell): string => text(cell.thinking ? `${profileModelKey(cell)} · ${cell.thinking}` : profileModelKey(cell));

export interface GridLayout { column: number; visible: number }
/** Cuántas columnas entran y de qué ancho: la más ancha manda, entre un mínimo legible y un máximo que deje ver dos. */
export function gridLayout(catalog: ProfileCatalog, width: number, rows: readonly ProfileRowDef[]): GridLayout {
	const widest = Math.max(0, ...catalog.profiles.flatMap((profile) => [visibleWidth(text(profile.name)) + 4, ...rows.map((row) => visibleWidth(cellLabel(profileCell(profile, row.key))))]));
	// Cada columna gasta su ancho más la barra y un espacio a cada lado.
	const label = labelWidth(rows);
	const column = Math.max(4, Math.min(Math.max(MIN_COLUMN, Math.min(MAX_COLUMN, widest)), width - label - 3));
	return { column, visible: Math.max(1, Math.min(catalog.profiles.length, Math.floor((width - label) / (column + 3)))) };
}
/** La primera columna visible que deja a `col` en pantalla. */
export function gridFirst(first: number, col: number, visible: number, count: number): number {
	const within = col < first ? col : col >= first + visible ? col - visible + 1 : first;
	return Math.max(0, Math.min(within, Math.max(0, count - visible)));
}

export interface GridView {
	catalog: ProfileCatalog;
	/** Las filas que se muestran, en orden. Lo guardado en otras claves no se ve ni se toca. */
	rows: readonly ProfileRowDef[];
	/** El perfil que usa esta sesión (el elegido acá o el predeterminado); null: ninguno. */
	session: string | null;
	/** Sin cursor la grilla es de sólo lectura. */
	cursor?: { row: number; col: number } | undefined;
	first: number;
}
export function gridLines(theme: Theme, view: GridView, width: number): string[] {
	const { catalog, cursor } = view;
	if (!catalog.profiles.length) return [theme.fg("muted", " Todavía no hay perfiles.")];
	const { column, visible } = gridLayout(catalog, width, view.rows);
	const first = Math.max(0, Math.min(view.first, catalog.profiles.length - visible));
	const shown = catalog.profiles.slice(first, first + visible);
	const pad = (value: string, size = column) => { const cut = truncateToWidth(value, size, "…"); return cut + " ".repeat(Math.max(0, size - visibleWidth(cut))); };
	const bar = theme.fg("border", "│");
	const margin = labelWidth(view.rows);
	const header = " ".repeat(margin) + shown.map((profile) => {
		const marks = `${catalog.defaultProfile === profile.name ? ` ${DEFAULT_MARK}` : ""}${view.session === profile.name ? ` ${SESSION_MARK}` : ""}`;
		// Las marcas no se recortan: el nombre cede el lugar.
		const name = truncateToWidth(text(profile.name), Math.max(1, column - visibleWidth(marks)), "…");
		return `${bar} ${theme.bold(name)}${theme.fg("accent", marks)}${" ".repeat(Math.max(0, column - visibleWidth(name) - visibleWidth(marks)))} `;
	}).join("");
	const rule = theme.fg("border", "─".repeat(margin) + shown.map(() => `┼${"─".repeat(column + 2)}`).join(""));
	const rows = view.rows.map((row, index) => {
		const label = ` ${row.label}`.padEnd(margin);
		return (row.key === "orchestrator" ? theme.bold(label) : label) + shown.map((profile, offset) => {
			const cell = profileCell(profile, row.key), value = pad(cellLabel(cell));
			if (cursor && cursor.row === index && cursor.col === first + offset) return `${bar}${theme.style(`[${value}]`, { fg: "accent", bold: true })}`;
			return `${bar} ${cell ? value : theme.fg("dim", value)} `;
		}).join("");
	});
	return [header, rule, ...rows];
}
