// Contrato entre la extensión de perfiles (que lee y escribe los perfiles locales) y la pestaña OMI. No hace I/O ni
// importa Pi: la vista sólo consume el último snapshot publicado para su sessionFile y pide abrir el editor por el bus.
import { resolve } from "node:path";
import type { ProfileCatalog, ProfileRowDef, ProfileSelection } from "../harness/model-profiles.ts";

/** El harness publicó un snapshot nuevo para `{ sessionFile }`; la vista debe volver a renderizar. */
export const PROFILE_EVENT = "omi:profiles";
/** OMI pide releer el snapshot local de perfiles de `{ sessionFile }`. */
export const PROFILE_REFRESH_EVENT = "omi:profiles:refresh";
/** La vista pide abrir la tabla de perfiles para `{ sessionFile, favorites }` (sessionFile null: sesión sin archivo): los favoritos del selector son del workspace. */
export const PROFILE_EDIT_EVENT = "omi:profiles:edit";
/** La tabla se cerró: `{ sessionFile, favorites }` trae los favoritos del selector para que el workspace los guarde. */
export const PROFILE_FAVORITES_EVENT = "omi:profiles:favorites";
const MAX_SESSIONS = 50;
/** Un evento de perfiles es de esta sesión si nombra su archivo; una sesión sin archivo (`--no-session`) viaja como null. */
export function profileEventMatches(event: unknown, sessionFile: string | undefined): boolean {
	if (!event || typeof event !== "object" || !("sessionFile" in event)) return false;
	if (event.sessionFile === null) return sessionFile === undefined;
	return typeof event.sessionFile === "string" && sessionFile !== undefined && resolve(event.sessionFile) === resolve(sessionFile);
}
/** Los favoritos de un PROFILE_FAVORITES_EVENT o de un PROFILE_EDIT_EVENT, si el evento es de esa sesión. */
export function profileFavorites(event: unknown, sessionFile: string | undefined): string[] | undefined {
	if (!profileEventMatches(event, sessionFile) || !event || typeof event !== "object") return undefined;
	return "favorites" in event && Array.isArray(event.favorites) ? event.favorites.filter((item): item is string => typeof item === "string" && item.length < 512).slice(0, 1000) : undefined;
}

export interface ProfileWorkSnapshot {
	/** `null`: se fijó explícitamente ningún perfil; `undefined`: el trabajo es legado y no tiene selección fijada. */
	selection: ProfileSelection | undefined;
}
/** El perfil de la sesión: `explicit` es lo que la persona eligió acá (undefined: sigue al predeterminado);
 * `effective`, el que usa (null: ninguno); `missing`, el elegido que ya no está en el catálogo. */
export interface ProfileSessionSnapshot { explicit: string | undefined; effective: string | null; missing?: string }
/** Snapshot puro por sesión. */
export interface ProfileSnapshot {
	catalog: ProfileCatalog;
	/** Las filas que muestran la subvista y la tabla, en orden. */
	rows: readonly ProfileRowDef[];
	session: ProfileSessionSnapshot;
	/** undefined: no hay un trabajo con perfil fijado, y la subvista no lo nombra. */
	work: ProfileWorkSnapshot | undefined;
}

const views = new Map<string, ProfileSnapshot>();
const errors = new Map<string, string>();
// Los resultados y errores son estados alternativos de una misma sesión: su orden compartido evita que los fallos
// de sesiones sin snapshot queden retenidos fuera del límite.
const sessions = new Map<string, undefined>();
function retainSession(file: string): void {
	sessions.delete(file); sessions.set(file, undefined);
	for (const oldest of sessions.keys()) {
		if (sessions.size <= MAX_SESSIONS) break;
		sessions.delete(oldest); views.delete(oldest); errors.delete(oldest);
	}
}
/** Lo último que publicó el harness para esa sesión. Sin I/O ni efectos. */
export function sessionProfileView(sessionFile: string): ProfileSnapshot | undefined { return views.get(resolve(sessionFile)); }
/** El error de lectura vigente para esa sesión; la vista lo muestra junto a la opción de recargar. */
export function profileViewError(sessionFile: string): string | undefined { return errors.get(resolve(sessionFile)); }
/** Guarda sin avisar: el harness emite PROFILE_EVENT después. */
export function storeProfileView(sessionFile: string, view: ProfileSnapshot): void {
	const file = resolve(sessionFile);
	views.delete(file); views.set(file, view); errors.delete(file); retainSession(file);
}
/** Invalida un snapshot cuando su lectura falla: la vista nunca presenta datos viejos como actuales. */
export function clearProfileView(sessionFile: string, reason?: string): void {
	const file = resolve(sessionFile); views.delete(file);
	if (reason) { errors.delete(file); errors.set(file, reason); retainSession(file); }
	else { errors.delete(file); sessions.delete(file); }
}
