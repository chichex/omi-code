// Presenter puro de la subvista Perfiles: la misma grilla que la tabla, sin cursor, más el estado de la sesión.
// Sólo recibe el snapshot ya publicado por el harness: renderizar no lee disco.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ProfileSnapshot } from "../development-profile-view.ts";
import { DEFAULT_MARK, EMPTY_CELL, SESSION_MARK, gridFirst, gridLayout, gridLines } from "./profiles-grid.ts";
import { surface, text } from "./presentation.ts";

function wrap(lines: readonly string[], width: number): string[] {
	return lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 1)).map(part => ` ${part}`));
}
const profileName = (name: string | null): string => name === null ? "ningún perfil" : text(name);

/** Catálogo local en grilla, perfil de la sesión y captura inmutable del trabajo actual. */
export function profilesViewLines(theme: Theme, profile: ProfileSnapshot | undefined, width: number, error?: string): string[] {
	const head = [theme.bold(" PERFILES DE MODELOS"), theme.fg("dim", " Enter editar la tabla · r releer · Esc volver a OMI")];
	if (!profile) return [...head, "", ...wrap([theme.fg(error ? "warning" : "muted", error ? `No se pudieron leer los perfiles: ${text(error)}. r vuelve a intentar.` : "Todavía no hay datos de perfiles para esta sesión.")], width)].map(line => surface(theme, line, width));
	const { catalog, session, work } = profile, count = catalog.profiles.length;
	// La grilla no se envuelve: se recorta a las columnas que entran, empezando por el perfil de la sesión.
	const inner = Math.max(1, width - 1), { visible } = gridLayout(catalog, inner);
	const first = gridFirst(0, Math.max(0, catalog.profiles.findIndex(item => item.name === session.effective)), visible, count);
	const grid = gridLines(theme, { catalog, session: session.effective, first }, inner);
	const more = count > visible ? [theme.fg("dim", ` Se ven ${visible} de ${count} perfiles: Enter abre la tabla completa.`)] : [];
	const legend = count ? [theme.fg("dim", ` ${EMPTY_CELL} hereda del orquestador   ${DEFAULT_MARK} predeterminado   ${SESSION_MARK} esta sesión`)] : [];
	const state: string[] = ["", theme.fg("accent", " ESTADO")];
	state.push(`Esta sesión: ${profileName(session.effective)}${session.explicit !== undefined && session.missing === undefined ? " · elegido acá" : session.effective === null ? "" : " · el predeterminado"}`);
	if (session.missing !== undefined) state.push(theme.fg("warning", `El perfil elegido acá («${text(session.missing)}») ya no existe: elegí otro en la tabla.`));
	state.push(`Predeterminado de esta máquina: ${profileName(catalog.defaultProfile)}`);
	if (!work) state.push("Trabajo activo: no hay un trabajo del harness en esta sesión");
	else if (work.selection === undefined) state.push("Trabajo activo: sin selección guardada · legado");
	else state.push(`Trabajo activo: ${profileName(work.selection?.name ?? null)} · fijado`);
	state.push("", theme.fg("dim", "El orquestador es el modelo de la sesión: lo usan las etapas vacías. Un trabajo nuevo fija el perfil de la sesión; los ya iniciados conservan su captura."));
	return [...head, "", ...grid, ...more, ...legend, ...wrap(state, width)].map(line => surface(theme, line, width));
}
