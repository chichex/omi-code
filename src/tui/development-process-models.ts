// Bloque 7 · Modelos: qué perfil usa por defecto esta máquina (vale para todos tus repos). Una sola pregunta.
// Crear, editar y eliminar perfiles se hace en la tabla de Perfiles (OMI › p), no acá. Sólo edita el borrador:
// el catálogo se escribe al Guardar.
import { PROFILE_ROWS, PROFILE_ROW_LABELS, parseProfileCatalog, profileCell, profileModelKey, type ModelProfile, type ProfileCatalog } from "../harness/model-profiles.ts";
import { visibleText } from "../harness/foundations.ts";
import { askPaged, type Ask, type Choice } from "./development-process-ask.ts";
import type { ProcessBlock } from "./development-process-draft.ts";

function summary(profile: ModelProfile): string {
	const assigned = PROFILE_ROWS.flatMap((row) => { const cell = profileCell(profile, row); return cell ? [`${PROFILE_ROW_LABELS[row]}: ${profileModelKey(cell)}${cell.thinking ? ` · ${cell.thinking}` : ""}`] : []; });
	return assigned.length ? visibleText(assigned.join(" · ")) : "Todas las etapas con el modelo del chat";
}
async function askDefault(ask: Ask, title: string, catalog: ProfileCatalog): Promise<string | null> {
	const named = (name: string | null) => name === null ? { label: "Ningún perfil", description: "Todas las etapas con el modelo del chat" } : { label: visibleText(name), description: summary(catalog.profiles.find((profile) => profile.name === name)!) };
	const choices: Choice<string | null>[] = [...catalog.profiles.map((profile) => ({ ...named(profile.name), value: profile.name })), { ...named(null), value: null }];
	return askPaged(ask, title, { id: "perfil", header: "Perfil", question: "¿Qué perfil de modelos usa por defecto?",
		detail: "Los perfiles son de esta máquina y valen para todos tus repos. Se crean y editan en la tabla de Perfiles (OMI › p). Los trabajos ya empezados no cambian.",
		choices, current: { value: catalog.defaultProfile, ...named(catalog.defaultProfile) } });
}

export const modelsBlock: ProcessBlock = {
	label: "Modelos",
	unavailable: () => undefined,
	today({ profiles }) {
		const count = profiles.profiles.length;
		if (!count) return "todavía no hay perfiles · se crean en la tabla de Perfiles (OMI › p)";
		return [`por defecto: ${profiles.defaultProfile ? visibleText(profiles.defaultProfile) : "ningún perfil"}`, count === 1 ? "1 perfil" : `${count} perfiles`, "de esta máquina, valen para todos tus repos"].join(" · ");
	},
	async edit(draft, _facts, ask, title) {
		// Sin perfiles no hay nada que elegir: la puerta ya dice dónde se crean.
		if (!draft.profiles.profiles.length) return draft;
		return { ...draft, profiles: parseProfileCatalog({ ...draft.profiles, defaultProfile: await askDefault(ask, title, draft.profiles) }) };
	},
};
