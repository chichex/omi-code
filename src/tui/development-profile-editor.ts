// Editor local de perfiles: abre la tabla sobre lo leído y, si la persona guarda, escribe el catálogo de esta máquina
// y la elección de la sesión. No lee KB ni registra comandos; cerrar sin guardar no escribe nada.
import type { ProfileCatalog } from "../harness/model-profiles.ts";
import type { DevelopmentProfiles } from "./development-profile-selection.ts";
import type { ProfilesTableResult } from "./workspace/profiles-table.ts";

export interface LocalProfileEditorInput {
	profiles: Pick<DevelopmentProfiles, "readCatalog" | "saveCatalog">;
	/** El perfil elegido hoy en la sesión; undefined: sigue al predeterminado. Se relee antes de guardar. */
	session: () => string | undefined;
	/** Guarda la elección de la sesión; null: vuelve a seguir al predeterminado. */
	selectSession: (name: string | null) => void;
	/** Muestra la tabla y devuelve cómo se cerró; undefined: la cerró otra UI o el apagado. */
	open: (draft: { catalog: ProfileCatalog; session: string | null }) => Promise<ProfilesTableResult | undefined>;
}
/** `confirmed`: la tabla se cerró con Ctrl+S, haya o no cambios que escribir. */
export interface LocalProfileEditResult { status: "saved" | "unchanged" | "cancelled"; favorites?: string[]; confirmed?: boolean }
const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
// Una instancia representa el catálogo local de la sesión: no se permiten dos tablas que puedan guardar sobre la misma lectura.
const activeEditors = new WeakSet<object>();

/** Edita y guarda sólo los perfiles locales. No pisa un catálogo o una elección que cambió desde que se abrió la tabla. */
export async function editLocalProfiles({ profiles, session, selectSession, open }: LocalProfileEditorInput): Promise<LocalProfileEditResult> {
	if (activeEditors.has(profiles)) throw new Error("Ya hay una edición de perfiles abierta.");
	activeEditors.add(profiles);
	try {
		const before = { catalog: await profiles.readCatalog(), session: session() ?? null };
		const result = await open(before);
		if (!result) return { status: "cancelled" };
		if (result.status !== "saved") return { status: result.status, favorites: result.favorites, confirmed: result.confirmed };
		if (!same(await profiles.readCatalog(), before.catalog)) throw new Error("Otro menú cambió los perfiles mientras editabas: no se guardaron los perfiles. Volvé a abrir Perfiles.");
		if ((session() ?? null) !== before.session) throw new Error("Otro menú cambió el perfil de esta sesión mientras editabas: no se guardaron los perfiles. Volvé a abrir Perfiles.");
		if (!same(before.catalog, result.catalog)) await profiles.saveCatalog(result.catalog);
		if (before.session !== result.session) selectSession(result.session);
		return { status: "saved", favorites: result.favorites, confirmed: true };
	} finally {
		activeEditors.delete(profiles);
	}
}
