import { realpath } from "node:fs/promises";
import { agentDir } from "../core/paths.ts";
import type { ProfileSelection } from "../harness/model-profiles.ts";
import { modelProfileStore, type ProfileWorkIdentity } from "./development-profile-store.ts";

export interface StartProfile { selection: ProfileSelection; consume: () => void }

/** La selección pendiente sólo la escribe la UI; el ticket de arranque no la puede especificar. */
export function developmentProfiles(homeDir: string) {
	const store = modelProfileStore(agentDir(homeDir));
	const pending = new Map<string, { name: string }>();
	return {
		...store,
		pendingName: (sessionFile: string) => pending.get(sessionFile)?.name,
		selectNext(sessionFile: string, name: string | undefined) {
			if (name === undefined) pending.delete(sessionFile);
			else pending.set(sessionFile, { name });
		},
		async forNewWork(sessionFile: string): Promise<StartProfile> {
			const requested = pending.get(sessionFile);
			const catalog = await store.readCatalog();
			const name = requested?.name ?? catalog.defaultProfile;
			const selection = name === null ? null : catalog.profiles.find(profile => profile.name === name);
			if (selection === undefined) throw new Error("El perfil elegido para el próximo trabajo ya no existe. Cambiá o cancelá la elección en los perfiles del harness.");
			return { selection, consume: () => { if (pending.get(sessionFile) === requested) pending.delete(sessionFile); } };
		},
	};
}
export type DevelopmentProfiles = ReturnType<typeof developmentProfiles>;

export async function profileWork(commonDir: string, issue: { number: number; url: string }): Promise<ProfileWorkIdentity> {
	return { commonDir: await realpath(commonDir), issue: issue.number, url: issue.url.toLowerCase() };
}
