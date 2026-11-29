import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { Phase, Workflow } from "./model.ts";
import { correctionInProgress } from "./execution-scope.ts";

export const PROFILE_STAGE_LABELS = {
	classify: "Clasificar", explore: "Explorar", plan: "Planificar", implement: "Implementar",
	verify: "Verificar (incluye lentes locales)", reviewLocal: "Review local post-PR",
} as const;
export type ProfileStage = keyof typeof PROFILE_STAGE_LABELS;
const PHASE_STAGES: Record<Phase, ProfileStage | undefined> = {
	explore: "explore", decide: "explore", recipe: "plan", diagnose: "plan", spec: "plan", approve: "plan",
	implement: "implement", verify: "verify", pr: undefined, review: undefined, land: undefined,
	ship: undefined, delivered: undefined, done: undefined, closed: undefined,
};
export const profileStage = (phase: Phase): ProfileStage | undefined => PHASE_STAGES[phase];
/** Etapa del trabajo: la fase manda; sólo una fase sin etapa (pr, review) con una corrección en curso es «Implementar». */
export const workStage = (state: Workflow): ProfileStage | undefined => profileStage(state.phase) ?? (correctionInProgress(state) ? "implement" : undefined);

const Name = Type.String({ minLength: 1, maxLength: 80 });
// Los IDs de catálogo son opacos; por ejemplo, el ID de un modelo de OpenRouter trae barras.
const ModelId = Type.Object({
	provider: Type.String({ minLength: 1, maxLength: 120, pattern: "^[a-zA-Z0-9._-]+$" }),
	id: Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\s\\x00-\\x1f\\x7f-\\x9f]+$" }),
}, { additionalProperties: false });
export type ProfileModelId = Static<typeof ModelId>;
const Models = Type.Object({
	classify: Type.Optional(ModelId), explore: Type.Optional(ModelId), plan: Type.Optional(ModelId),
	implement: Type.Optional(ModelId), verify: Type.Optional(ModelId), reviewLocal: Type.Optional(ModelId),
}, { additionalProperties: false });
const Profile = Type.Object({ name: Name, models: Models }, { additionalProperties: false });
export type ModelProfile = Static<typeof Profile>;
export const SelectionSchema = Type.Union([Type.Null(), Profile]);
export type ProfileSelection = Static<typeof SelectionSchema>;
const Catalog = Type.Object({
	version: Type.Literal(1), defaultProfile: Type.Union([Type.Null(), Name]), profiles: Type.Array(Profile, { maxItems: 64 }),
}, { additionalProperties: false });
export type ProfileCatalog = Static<typeof Catalog>;

const visible = (value: string): boolean => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const validProfileText = ({ name, models }: ModelProfile): boolean =>
	!!name.trim() && name.trim() === name && visible(name) && Object.values(models).every(m => m && visible(m.id));

export function parseProfileCatalog(value: unknown): ProfileCatalog {
	if (!Value.Check(Catalog, value) || !value.profiles.every(validProfileText)) {
		throw new Error("Catálogo de perfiles inválido");
	}
	const names = new Set(value.profiles.map(p => p.name));
	if (names.size !== value.profiles.length || (value.defaultProfile !== null && !names.has(value.defaultProfile))) {
		throw new Error("Catálogo de perfiles inválido: nombres repetidos o perfil predeterminado inexistente");
	}
	return value;
}
export function parseProfileSelection(value: unknown): ProfileSelection {
	if (!Value.Check(SelectionSchema, value) || (value !== null && !validProfileText(value))) {
		throw new Error("Selección guardada de perfil inválida");
	}
	return value;
}

type RoutableModel = ProfileModelId & { api?: string };
interface ModelCatalog<M extends RoutableModel> {
	find(provider: string, id: string): M | undefined;
	hasConfiguredAuth(model: M): boolean;
}
export const profileModelKey = (model: ProfileModelId): string => `${model.provider}/${model.id}`;
export function resolveProfileModel<M extends RoutableModel>(catalog: ModelCatalog<M>, base: M | undefined, profile: ProfileSelection | undefined, stage: ProfileStage | undefined): M | undefined {
	const target = stage && profile?.models[stage];
	if (!stage || !target) return base;
	const label = `${PROFILE_STAGE_LABELS[stage]} · ${profileModelKey(target)}`;
	const model = catalog.find(target.provider, target.id);
	if (!model || model.provider !== target.provider || model.id !== target.id || model.api === "pi-virtual") {
		throw new Error(`${label}: el modelo no está disponible en el catálogo local.`);
	}
	if (!catalog.hasConfiguredAuth(model)) throw new Error(`${label}: falta autenticación configurada para ese proveedor.`);
	return model;
}
