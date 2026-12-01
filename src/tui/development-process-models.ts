// Bloque 7 · Modelos: el perfil por defecto de esta máquina (vale para todos tus repos) y la edición de perfiles:
// crear, editar una etapa por pregunta, eliminar y usar uno sólo en el próximo trabajo de esta sesión.
// Reemplaza a /omi-work profiles. Sólo edita el borrador: el catálogo se escribe al Guardar.
import { parseProfileCatalog, PROFILE_STAGE_LABELS, profileModelKey, type ModelProfile, type ProfileCatalog, type ProfileModelId, type ProfileStage } from "../harness/model-profiles.ts";
import { visibleText } from "../harness/foundations.ts";
import { askOne, askPaged, type Ask, type Choice } from "./development-process-ask.ts";
import type { ProcessBlock, ProcessDraft, ProcessFacts } from "./development-process-draft.ts";

const STAGES = Object.keys(PROFILE_STAGE_LABELS) as ProfileStage[];
const HEADERS: Record<ProfileStage, string> = { classify: "Clasificar", explore: "Explorar", plan: "Planificar", implement: "Implementar", verify: "Verificar", reviewLocal: "Review local" };
const EDIT = Symbol("editar");
type Action = { kind: "done" } | { kind: "create" } | { kind: "edit"; name: string } | { kind: "delete"; name: string } | { kind: "next" };
const sameAction = (a: Action, b: Action) => JSON.stringify(a) === JSON.stringify(b);

function summary(profile: ModelProfile): string {
	const assigned = STAGES.flatMap((stage) => { const model = profile.models[stage]; return model ? [`${HEADERS[stage]}: ${profileModelKey(model)}`] : []; });
	return assigned.length ? visibleText(assigned.join(" · ")) : "Todas las etapas con el modelo base";
}
async function askDefault(ask: Ask, title: string, catalog: ProfileCatalog): Promise<string | null | typeof EDIT> {
	const named = (name: string | null) => name === null ? { label: "Ningún perfil", description: "Todas las etapas con el modelo base del chat" } : { label: visibleText(name), description: summary(catalog.profiles.find((profile) => profile.name === name)!) };
	const choices: Choice<string | null | typeof EDIT>[] = [...catalog.profiles.map((profile) => ({ ...named(profile.name), value: profile.name })), { ...named(null), value: null }, { label: "Editar perfiles", description: "Crear, editar, eliminar o usar uno sólo en el próximo trabajo", value: EDIT }];
	return askPaged(ask, title, { id: "perfil", header: "Perfil", question: "¿Qué perfil de modelos usa por defecto?", detail: "Los perfiles son de esta máquina y valen para todos tus repos. Los trabajos ya empezados no cambian.",
		choices, current: { value: catalog.defaultProfile, ...named(catalog.defaultProfile) } });
}
async function askAction(ask: Ask, title: string, catalog: ProfileCatalog, facts: Pick<ProcessFacts, "session">): Promise<Action> {
	const choices: Choice<Action>[] = [
		{ label: "Listo", description: "Vuelve a elegir el perfil por defecto", value: { kind: "done" } },
		...(catalog.profiles.length < 64 ? [{ label: "Crear perfil", description: "Un perfil nuevo; después elegís el modelo de cada etapa", value: { kind: "create" } } as Choice<Action>] : []),
		...catalog.profiles.map((profile): Choice<Action> => ({ label: visibleText(`Editar ${profile.name}`), description: summary(profile), value: { kind: "edit", name: profile.name } })),
		...catalog.profiles.map((profile): Choice<Action> => ({ label: visibleText(`Eliminar ${profile.name}`), description: "Los trabajos ya empezados no cambian", value: { kind: "delete", name: profile.name } })),
		...(facts.session && catalog.profiles.length ? [{ label: "Usar uno sólo en el próximo trabajo", description: "Vale para el próximo trabajo de esta sesión", value: { kind: "next" } } as Choice<Action>] : []),
	];
	return askPaged(ask, `${title} · Perfiles`, { id: "perfiles", header: "Perfiles", question: "¿Qué hacés con los perfiles?", choices, current: choices[0], same: sameAction });
}
async function askName(ask: Ask, title: string, catalog: ProfileCatalog): Promise<string | null> {
	return askOne<string | null>(ask, `${title} · Nuevo perfil`, { id: "nombre", header: "Nombre", question: "¿Cómo se llama el perfil?", detail: "Por ejemplo: Rápido o Cuidadoso.",
		choices: [{ label: "Volver", description: "No crea un perfil", value: null }],
		free: { validate: (text) => { const name = text.trim(); return !name || name.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ? "Un nombre visible de hasta 80 caracteres" : catalog.profiles.some((profile) => profile.name === name) ? "Ya hay un perfil con ese nombre" : undefined; }, parse: (text) => text.trim() } });
}
/** Una pregunta por etapa: un modelo del catálogo o el modelo base. */
async function editStages(ask: Ask, title: string, profile: ModelProfile, models: readonly ProfileModelId[]): Promise<ModelProfile> {
	const byKey = new Map(models.map((model) => [profileModelKey(model), model]));
	const next: ModelProfile = { name: profile.name, models: { ...profile.models } };
	for (const stage of STAGES) {
		const current = profile.models[stage], key = current ? profileModelKey(current) : "";
		const choices: Choice<string>[] = [{ label: "Usar el modelo base", description: "El modelo del chat", value: "" }, ...[...byKey.keys()].map((value) => ({ label: visibleText(value), description: "Del catálogo de esta máquina", value }))];
		const chosen = await askPaged(ask, visibleText(`${title} · ${profile.name}`), { id: stage, header: HEADERS[stage], question: `¿Qué modelo usa en ${PROFILE_STAGE_LABELS[stage]}?`, choices,
			current: { value: key, label: key ? visibleText(key) : "Usar el modelo base", description: key && !byKey.has(key) ? "El de hoy; no está en el catálogo de esta máquina" : "El de hoy" } });
		if (!chosen) delete next.models[stage];
		else next.models[stage] = byKey.get(chosen) ?? current!;
	}
	return next;
}
async function pickProfile(ask: Ask, title: string, catalog: ProfileCatalog, current: string | null): Promise<string | null> {
	return askPaged<string | null>(ask, `${title} · Próximo trabajo`, { id: "proximo", header: "Próximo", question: "¿Qué perfil usa sólo el próximo trabajo de esta sesión?",
		choices: [...catalog.profiles.map((profile) => ({ label: visibleText(profile.name), description: summary(profile), value: profile.name })), { label: "El predeterminado", description: "Sin elección: usa el perfil por defecto", value: null }],
		current: current === null ? undefined : { value: current, label: visibleText(current), description: "El elegido hoy" } });
}

export interface ModelProfilesDraft { readonly profiles: ProfileCatalog; readonly next: string | null }
export interface ModelProfilesFacts { models(): readonly ProfileModelId[]; readonly session: boolean }
/** Preguntas puras compartidas por el bloque Modelos y el editor directo de Perfiles. No guarda nada. */
export async function editModelProfiles(draft: ModelProfilesDraft, facts: ModelProfilesFacts, ask: Ask, title: string): Promise<ModelProfilesDraft> {
	let catalog = draft.profiles, next = draft.next;
	for (;;) {
		const chosen = await askDefault(ask, title, catalog);
		if (chosen !== EDIT) return { profiles: parseProfileCatalog({ ...catalog, defaultProfile: chosen }), next };
		for (let action = await askAction(ask, title, catalog, facts); action.kind !== "done"; action = await askAction(ask, title, catalog, facts)) {
			if (action.kind === "create") {
				const name = await askName(ask, title, catalog);
				if (name !== null) catalog = { ...catalog, profiles: [...catalog.profiles, await editStages(ask, title, { name, models: {} }, facts.models())] };
			} else if (action.kind === "edit") {
				const edited = await editStages(ask, title, catalog.profiles.find((profile) => profile.name === action.name)!, facts.models());
				catalog = { ...catalog, profiles: catalog.profiles.map((profile) => profile.name === edited.name ? edited : profile) };
			} else if (action.kind === "delete") {
				catalog = { ...catalog, defaultProfile: catalog.defaultProfile === action.name ? null : catalog.defaultProfile, profiles: catalog.profiles.filter((profile) => profile.name !== action.name) };
				if (next === action.name) next = null;
			} else next = await pickProfile(ask, title, catalog, next);
			catalog = parseProfileCatalog(catalog);
		}
	}
}

export const modelsBlock: ProcessBlock = {
	label: "Modelos",
	unavailable: () => undefined,
	today({ profiles, next }) {
		const count = profiles.profiles.length;
		return [`por defecto: ${profiles.defaultProfile ? visibleText(profiles.defaultProfile) : "ningún perfil"}`, count === 1 ? "1 perfil" : `${count} perfiles`, ...(next ? [visibleText(`próximo trabajo: ${next}`)] : []), "de esta máquina, valen para todos tus repos"].join(" · ");
	},
	async edit(draft, facts, ask, title) {
		const edited = await editModelProfiles({ profiles: draft.profiles, next: draft.next }, facts, ask, title);
		return { ...draft, ...edited };
	},
};
