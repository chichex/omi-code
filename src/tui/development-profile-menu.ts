import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROFILE_STAGE_LABELS, parseProfileSelection, profileModelKey, type ModelProfile, type ProfileStage } from "../harness/model-profiles.ts";
import type { DevelopmentProfiles } from "./development-profile-selection.ts";

const BASE = "Sin asignación · usar modelo base";
const NONE = "Ningún perfil";
const CREATE = "Crear perfil", EDIT = "Editar perfil", DELETE = "Eliminar perfil";
const DEFAULT = "Cambiar predeterminado", NEXT = "Elegir para el próximo trabajo", CANCEL = "Cancelar elección para el próximo trabajo";
const stages = Object.keys(PROFILE_STAGE_LABELS) as ProfileStage[];

async function editProfile(ctx: ExtensionContext, profile: ModelProfile): Promise<ModelProfile | undefined> {
	const stage = await choose(ctx, `Etapas de ${profile.name}`, stages.map(stage => {
		const model = profile.models[stage];
		return [`${PROFILE_STAGE_LABELS[stage]} · ${model ? profileModelKey(model) : BASE}`, stage];
	}));
	if (!stage) return;
	const available = ctx.modelRegistry.getAvailable().filter(model => model.api !== "pi-virtual");
	const choices = new Map<string, { provider: string; id: string } | null>([[BASE, null]]);
	for (const { provider, id } of available) {
		try {
			const candidate = { provider, id };
			parseProfileSelection({ name: profile.name, models: { [stage]: candidate } });
			choices.set(profileModelKey(candidate), candidate);
		} catch { /* No ofrecer identidades que el formato local no admite. */ }
	}
	const selected = await choose(ctx, PROFILE_STAGE_LABELS[stage], [...choices]);
	if (selected === undefined) return;
	const models = { ...profile.models };
	if (selected) models[stage] = selected;
	else delete models[stage];
	return { ...profile, models };
}

async function choose<T>(ctx: ExtensionContext, title: string, choices: [string, T][]): Promise<T | undefined> {
	const answer = await ctx.ui.select(title, choices.map(([label]) => label));
	return choices.find(([label]) => label === answer)?.[1];
}

/** Comando interactivo: no leer opciones de argumentos, tools, issue, repo ni KB. */
export async function showDevelopmentProfiles(ctx: ExtensionContext, store: DevelopmentProfiles): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("Los perfiles del harness se administran desde la TUI.");
	const session = ctx.sessionManager.getSessionFile();
	const catalog = await store.readCatalog();
	const pending = session && store.pendingName(session);
	const title = `Perfiles del harness · predeterminado: ${catalog.defaultProfile ?? "ninguno"}${pending ? ` · próximo trabajo: ${pending}` : ""}`;
	const actions = [CREATE, ...(catalog.profiles.length ? [EDIT, DELETE, DEFAULT, ...(session ? [NEXT] : [])] : []), ...(pending ? [CANCEL] : [])];
	const action = await ctx.ui.select(title, actions);
	const save = async (next: typeof catalog) => {
		if (JSON.stringify(await store.readCatalog()) !== JSON.stringify(catalog)) throw new Error("Otro menú cambió el catálogo. Abrí los perfiles de nuevo.");
		await store.saveCatalog(next);
		ctx.ui.notify("Perfiles guardados. Los trabajos ya iniciados no cambian.", "info");
	};
	if (action === CREATE) {
		const name = (await ctx.ui.input("Nombre del perfil"))?.trim();
		if (name) await save({ ...catalog, profiles: [...catalog.profiles, { name, models: {} }] });
		return;
	}
	if (session && action === CANCEL) {
		store.selectNext(session, undefined);
		ctx.ui.notify("Elección cancelada. El próximo trabajo nuevo usará el predeterminado.", "info");
		return;
	}
	const options: [string, ModelProfile][] = catalog.profiles.map(profile => [profile.name, profile]);
	if (action === DEFAULT) {
		const names: [string, string | null][] = options.map(([name]) => [name, name]);
		let none = NONE;
		while (names.some(([label]) => label === none)) none += " · sin asignación";
		const name = await choose(ctx, DEFAULT, [...names, [none, null]]);
		if (name !== undefined) await save({ ...catalog, defaultProfile: name });
		return;
	}
	if (action !== EDIT && action !== DELETE && action !== NEXT) return;
	const profile = await choose(ctx, action, options);
	if (!profile) return;
	if (action === NEXT && session) {
		store.selectNext(session, profile.name);
		ctx.ui.notify(`Próximo trabajo: ${profile.name} · elección de un solo uso en esta sesión.`, "info");
	} else if (action === EDIT) {
		const edited = await editProfile(ctx, profile);
		if (edited) await save({ ...catalog, profiles: catalog.profiles.map(p => p.name === edited.name ? edited : p) });
	} else if (action === DELETE && await ctx.ui.confirm(`Eliminar perfil ${profile.name}`, "No modifica trabajos ya iniciados.")) {
		await save({ ...catalog, defaultProfile: catalog.defaultProfile === profile.name ? null : catalog.defaultProfile, profiles: catalog.profiles.filter(p => p.name !== profile.name) });
		if (session && pending === profile.name) store.selectNext(session, undefined);
	}
}
