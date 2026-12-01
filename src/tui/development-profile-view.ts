// Contrato entre el harness (que lee y escribe los perfiles locales) y la pestaña OMI. No hace I/O ni importa Pi:
// la vista sólo consume el último snapshot publicado para su sessionFile y pide abrir el editor por el bus.
import { resolve } from "node:path";
import type { ProfileCatalog, ProfileSelection } from "../harness/model-profiles.ts";

/** El harness publicó un snapshot nuevo para `{ sessionFile }`; la vista debe volver a renderizar. */
export const PROFILE_EVENT = "omi:profiles";
/** OMI pide releer el snapshot local de perfiles de `{ sessionFile }`. */
export const PROFILE_REFRESH_EVENT = "omi:profiles:refresh";
/** La vista pide abrir el editor local de perfiles para `{ sessionFile }`. */
export const PROFILE_EDIT_EVENT = "omi:profiles:edit";
const MAX_SESSIONS = 50;

export interface ProfileWorkSnapshot {
	/** `null`: se fijó explícitamente ningún perfil; `undefined`: el trabajo es legado y no tiene selección fijada. */
	selection: ProfileSelection | undefined;
}
/** Snapshot puro por sesión. `next` undefined significa que no hay elección de un solo uso y se usa el predeterminado. */
export interface ProfileSnapshot {
	catalog: ProfileCatalog;
	next: string | undefined;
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
