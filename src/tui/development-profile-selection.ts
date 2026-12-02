import { realpath } from "node:fs/promises";
import { agentDir } from "../core/paths.ts";
import type { ProfileSelection } from "../harness/model-profiles.ts";
import { resolveSessionProfile } from "./development-profile-session.ts";
import { modelProfileStore, type ProfileWorkIdentity } from "./development-profile-store.ts";

export interface StartProfile { selection: ProfileSelection }

/** El catálogo local y las capturas por trabajo. La elección de la sesión la lee quien llama: vive en su rama. */
export function developmentProfiles(homeDir: string) {
	const store = modelProfileStore(agentDir(homeDir));
	return {
		...store,
		/** El perfil que fija un trabajo nuevo: el elegido en la sesión o el predeterminado. No se gasta al usarlo. */
		async forNewWork(chosen: string | undefined): Promise<StartProfile> {
			const { profile, missing } = resolveSessionProfile(await store.readCatalog(), chosen);
			// No se arranca con otro perfil que el elegido: podría mandar el trabajo a otro proveedor.
			if (missing !== undefined) throw new Error("El perfil elegido para esta sesión ya no existe. Elegí otro en Perfiles (OMI › p) antes de empezar el trabajo.");
			return { selection: profile };
		},
	};
}
export type DevelopmentProfiles = ReturnType<typeof developmentProfiles>;

export async function profileWork(commonDir: string, issue: { number: number; url: string }): Promise<ProfileWorkIdentity> {
	return { commonDir: await realpath(commonDir), issue: issue.number, url: issue.url.toLowerCase() };
}
