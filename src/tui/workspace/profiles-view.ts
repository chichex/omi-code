// Presenter puro de la subvista Perfiles (#122): primero el estado (el perfil que usa esta sesión, el que fijó el trabajo
// activo si lo hay y el predeterminado, con una línea si difieren) y después la grilla, con las filas del snapshot. Si no
// entran todos los perfiles, se lee uno completo a la vez y ← → recorren los demás, en vez de recortar varias columnas.
// Sólo recibe el snapshot ya publicado: renderizar no lee disco ni cambia ninguna selección.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ProfileSnapshot } from "../development-profile-view.ts";
import { gridLayout, gridLegend, gridLines } from "./profiles-grid.ts";
import { surface, text } from "./presentation.ts";
import { mark } from "./semantics.ts";

/** Ancho de la etiqueta de un campo de estado. Con menos ancho que `STACK`, la etiqueta va arriba y el valor debajo. */
const LABEL = 16, STACK = 48;
function wrap(lines: readonly string[], width: number): string[] {
	return lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 1)).map(part => ` ${part}`));
}
/** Etiqueta y valor alineados; en panes angostos la etiqueta va arriba, y el valor se parte sin cortarse. */
function field(t: Theme, label: string, value: string, width: number): string[] {
	if (width < STACK) return [` ${t.bold(label)}`, ...wrapTextWithAnsi(value, Math.max(1, width - 4)).map((part) => `   ${part}`)];
	return wrapTextWithAnsi(value, Math.max(1, width - 1 - LABEL)).map((part, index) => ` ${index ? " ".repeat(LABEL) : t.bold(label.padEnd(LABEL))}${part}`);
}
const profileName = (name: string | null): string => name === null ? "ningún perfil" : text(name);

/** El perfil que se ve cuando no entran todos: el que eligió la persona con ← → o, si no eligió, el de la sesión. Siempre dentro del catálogo. */
export function profilesFocus(profile: ProfileSnapshot | undefined, current: number | undefined, delta = 0): number {
	const count = profile?.catalog.profiles.length ?? 0;
	if (!profile || !count) return 0;
	const own = Math.max(0, profile.catalog.profiles.findIndex((item) => item.name === profile.session.effective));
	return Math.max(0, Math.min(count - 1, (current ?? own) + delta));
}

/** Estado, grilla y catálogo local. `focus`: el perfil a la vista cuando la grilla completa no entra. */
export function profilesViewLines(theme: Theme, profile: ProfileSnapshot | undefined, width: number, error?: string, focus?: number): string[] {
	const head = [theme.bold(" PERFILES DE MODELOS"), ...wrap([theme.fg("dim", "Enter editar la tabla · r releer · Esc volver a OMI")], width)];
	if (!profile) return [...head, "", ...wrap([error ? mark(theme, "failed", `No se pudieron leer los perfiles: ${text(error)}. r vuelve a intentar.`) : mark(theme, "loading", "Todavía no hay datos de perfiles para esta sesión.")], width)].map(line => surface(theme, line, width));
	const { catalog, rows, session, work } = profile, count = catalog.profiles.length;
	// Estado: lo primero que se mira. Cada valor dice lo que es; lo que no se sabe o no aplica no se presenta como un perfil.
	const effective = profileName(session.effective);
	const fromSession = session.explicit !== undefined && session.missing === undefined ? " · elegido acá" : session.effective === null ? "" : " · el predeterminado";
	// Sin un trabajo con perfil fijado no hay nada que mostrar en esa fila: no se dice que falta.
	const pinned = !work ? undefined
		: work.selection === undefined ? mark(theme, "unknown", "sin selección guardada · legado")
		: `${theme.bold(profileName(work.selection?.name ?? null))} · fijado`;
	const state: string[] = [...field(theme, "Esta sesión", `${theme.bold(effective)}${fromSession}`, width), ...(pinned === undefined ? [] : field(theme, "Trabajo activo", pinned, width)), ...field(theme, "Predeterminado", `${theme.bold(profileName(catalog.defaultProfile))} · de esta máquina`, width)];
	const lines: string[] = [...head, ""];
	lines.push(...state);
	if (session.missing !== undefined) lines.push(...wrap([mark(theme, "attention", `El perfil elegido acá («${text(session.missing)}») ya no existe: elegí otro en la tabla.`)], width));
	// Una diferencia real entre lo que fijó el trabajo y lo que usaría uno nuevo; un trabajo legado o ausente no es una diferencia.
	if (work?.selection !== undefined && (work.selection?.name ?? null) !== session.effective) {
		lines.push(...wrap([mark(theme, "attention", `Difieren: el trabajo conserva «${profileName(work.selection?.name ?? null)}», fijado al empezar; esta sesión usa «${effective}» para los trabajos nuevos.`)], width));
	}
	// La grilla: completa si entra; si no, el perfil a la vista con su posición y cómo recorrer.
	const inner = Math.max(1, width - 1);
	const all = gridLayout(catalog, inner, rows).visible >= count;
	const at = profilesFocus(profile, focus);
	lines.push("");
	if (!count) lines.push(theme.fg("muted", " Todavía no hay perfiles."));
	else {
		if (!all) lines.push(...wrap([theme.fg("accent", `Perfil ${at + 1} de ${count} · ← → recorrer`)], width));
		const shown = all ? catalog : { ...catalog, profiles: [catalog.profiles[at]!] };
		lines.push(...gridLines(theme, { catalog: shown, rows, session: session.effective, first: 0 }, inner));
		lines.push(...wrap([theme.fg("dim", gridLegend(rows))], width));
	}
	// Con más filas, cada una es un agente de OMI Flow (#133); una vacía usa el modelo del chat, que es el Orquestador.
	lines.push("", ...wrap([theme.fg("dim", rows.length > 1
		? "El Orquestador es el modelo del chat de esta sesión. Cada otra fila es un agente de OMI Flow; vacía, usa el del chat."
		: "El Orquestador es el modelo del chat de esta sesión.")], width));
	return lines.map(line => surface(theme, line, width));
}
