// Presenter puro de la subvista Perfiles. Sólo recibe el snapshot ya publicado por el harness: renderizar no lee disco.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ProfileSnapshot } from "../development-profile-view.ts";
import { surface, text } from "./presentation.ts";

function wrap(lines: readonly string[], width: number): string[] {
	return lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 1)).map(part => ` ${part}`));
}
const profileName = (name: string | null): string => name === null ? "ningún perfil" : text(name);

/** Catálogo local, prioridades y captura inmutable del trabajo actual. */
export function profilesViewLines(theme: Theme, profile: ProfileSnapshot | undefined, width: number, error?: string): string[] {
	const lines: string[] = [theme.bold(" PERFILES DE MODELOS"), theme.fg("dim", " Enter editar · Esc volver a OMI")];
	if (!profile) lines.push("", theme.fg(error ? "warning" : "muted", error ? `No se pudieron leer los perfiles: ${text(error)}. r vuelve a intentar.` : "Todavía no hay datos de perfiles para esta sesión."));
	else {
		const { catalog, next, work } = profile;
		lines.push("", theme.fg("accent", " ESTADO LOCAL"));
		lines.push(`Disponibles: ${catalog.profiles.length ? catalog.profiles.map(item => text(item.name)).join(" · ") : "ninguno"}`);
		lines.push(`Predeterminado local: ${profileName(catalog.defaultProfile)}`);
		lines.push(next === undefined ? "Próximo trabajo: usa el predeterminado local" : `Próximo trabajo: ${text(next)} · un solo uso`);
		if (!work) lines.push("Trabajo activo: no hay un trabajo del harness en esta sesión");
		else if (work.selection === undefined) lines.push("Trabajo activo: sin selección guardada · legado");
		else lines.push(`Trabajo activo: ${profileName(work.selection?.name ?? null)} · fijado`);
		lines.push("", theme.fg("dim", "Un perfil disponible no queda seleccionado por existir. El próximo trabajo usa primero la elección de un solo uso y, si no la hay, el predeterminado local. Los trabajos ya iniciados conservan su captura fijada."));
	}
	return wrap(lines, width).map(line => surface(theme, line, width));
}
