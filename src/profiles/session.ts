// El perfil de modelos de una sesión. Cada sesión sigue al predeterminado de la máquina hasta que la persona elige
// otro en la tabla de Perfiles. La elección vive en la rama de la sesión: sobrevive a retomarla y viaja a las sesiones
// que nacen de ella. La entrada conserva el nombre que le dio el harness viejo: así la leen las sesiones guardadas.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelProfile, ProfileCatalog } from "./catalog.ts";

export const SESSION_PROFILE_ENTRY = "omi-development-session-profile";
type Sessions = Pick<ExtensionContext, "sessionManager">;

/** El perfil que la persona eligió para esta sesión. undefined: no eligió y sigue al predeterminado. */
export function sessionProfileName(ctx: Sessions): string | undefined {
	const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === SESSION_PROFILE_ENTRY);
	const data: unknown = entry?.type === "custom" ? entry.data : undefined;
	return data && typeof data === "object" && "profile" in data && typeof data.profile === "string" ? data.profile : undefined;
}
/** Una sesión nueva (la del repo principal) hereda la elección de la que la crea. */
export function copySessionProfile(ctx: Sessions, target: { appendCustomEntry(customType: string, data?: unknown): unknown }): void {
	const name = sessionProfileName(ctx);
	if (name !== undefined) target.appendCustomEntry(SESSION_PROFILE_ENTRY, { profile: name });
}
export interface SessionProfile {
	/** El perfil que usa la sesión; null: ninguno (ni elegido ni predeterminado). */
	profile: ModelProfile | null;
	/** El perfil elegido en la sesión que ya no está en el catálogo: se cayó al predeterminado. */
	missing?: string;
}
export function resolveSessionProfile(catalog: ProfileCatalog, chosen: string | undefined): SessionProfile {
	const named = (name: string | null) => name === null ? undefined : catalog.profiles.find((profile) => profile.name === name);
	const own = chosen === undefined ? undefined : named(chosen);
	if (own) return { profile: own };
	const fallback = named(catalog.defaultProfile) ?? null;
	return chosen === undefined ? { profile: fallback } : { profile: fallback, missing: chosen };
}
