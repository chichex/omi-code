// Editor local de perfiles: usa las mismas preguntas puras que el bloque Modelos de /omi-foundations, pero no lee KB,
// no registra comandos y sólo guarda catálogo local + elección de un solo uso cuando la persona confirma Guardar.
import type { ProfileCatalog, ProfileModelId } from "../harness/model-profiles.ts";
import { askOne, FlowCancelled, type Ask } from "./development-process-ask.ts";
import { editModelProfiles } from "./development-process-models.ts";
import type { DevelopmentProfiles } from "./development-profile-selection.ts";

export type LocalProfileEditResult = "saved" | "unchanged" | "cancelled";
export interface LocalProfileEditorInput {
	profiles: DevelopmentProfiles;
	sessionFile: string;
	models: () => readonly ProfileModelId[];
	ask: Ask;
	title?: string;
}
type Draft = { profiles: ProfileCatalog; next: string | null };
const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
// Una instancia representa el catálogo local de la sesión: no se permiten dos diálogos que puedan guardar sobre la misma lectura.
const activeEditors = new WeakSet<object>();

/** No pisa un catálogo o elección next que cambió desde que se abrió el editor. */
async function saveOptimistically(profiles: DevelopmentProfiles, sessionFile: string, before: Draft, after: Draft): Promise<void> {
	if (!same(await profiles.readCatalog(), before.profiles)) throw new Error("Otro menú cambió los perfiles mientras editabas: no se guardaron los perfiles. Volvé a abrir Perfiles.");
	if ((profiles.pendingName(sessionFile) ?? null) !== before.next) throw new Error("Otro menú cambió el perfil del próximo trabajo mientras editabas: no se guardaron los perfiles. Volvé a abrir Perfiles.");
	if (!same(before.profiles, after.profiles)) await profiles.saveCatalog(after.profiles);
	if (before.next !== after.next) profiles.selectNext(sessionFile, after.next ?? undefined);
}

/** Edita y guarda sólo los perfiles locales. Esc o Cancelar no escriben nada. */
export async function editLocalProfiles({ profiles, sessionFile, models, ask, title = "Perfiles de modelos" }: LocalProfileEditorInput): Promise<LocalProfileEditResult> {
	if (activeEditors.has(profiles)) throw new Error("Ya hay una edición de perfiles abierta.");
	activeEditors.add(profiles);
	try {
		const before: Draft = { profiles: await profiles.readCatalog(), next: profiles.pendingName(sessionFile) ?? null };
		let after: Draft;
		try {
			after = await editModelProfiles(before, { models, session: true }, ask, title);
			if (same(before, after)) return "unchanged";
			const action = await askOne(ask, `${title} · Guardar perfiles locales`, {
				id: "guardar", header: "Guardar", question: "¿Guardás estos perfiles locales?",
				choices: [
					{ label: "Guardar", description: "Escribe el catálogo de esta máquina y la elección del próximo trabajo" , value: "save" as const },
					{ label: "Cancelar", description: "Descarta los cambios de perfiles", value: "cancel" as const },
				],
				current: { label: "Guardar", description: "Escribe el catálogo de esta máquina y la elección del próximo trabajo", value: "save" as const }, tag: "",
			});
			if (action === "cancel") return "cancelled";
		} catch (error) {
			if (error instanceof FlowCancelled) return "cancelled";
			throw error;
		}
		await saveOptimistically(profiles, sessionFile, before, after);
		return "saved";
	} finally {
		activeEditors.delete(profiles);
	}
}
