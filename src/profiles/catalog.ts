// El catálogo local de perfiles de modelos: qué perfiles hay, cuál es el predeterminado y qué modelo tiene cada fila.
// Una fila es el Orquestador (el modelo del chat) o un agente de OMI Flow, como el Implementador. Lo elegido en una fila
// que hoy no se muestra queda guardado para el step que la vuelva a usar.
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

/** Una fila de la tabla: su clave de texto (`orchestrator`, `implementer`, `pr.security`) y cómo se llama en pantalla. */
export interface ProfileRowDef { key: string; label: string }
export const ORCHESTRATOR_ROW: ProfileRowDef = { key: "orchestrator", label: "Orquestador" };
/** El agente de `implementation` en OMI Flow (#133, Fase 1). */
export const IMPLEMENTER_ROW: ProfileRowDef = { key: "implementer", label: "Implementador" };
/** Cada fila nueva de OMI Flow toma su valor de la vieja equivalente, así no hay que volver a elegir. La vieja se mueve una vez:
 * si quedara, vaciar la nueva la volvería a copiar. Ej.: `implement` (Implementar) → `implementer` (Implementador). */
const ROW_ORIGINS: Readonly<Record<string, string>> = { implementer: "implement" };
function withRowOrigins(profile: ModelProfile): ModelProfile {
	const models = { ...profile.models };
	for (const [row, origin] of Object.entries(ROW_ORIGINS)) {
		const old = models[origin];
		if (old === undefined) continue;
		if (models[row] === undefined) models[row] = old;
		delete models[origin];
	}
	return { ...profile, models };
}
export const PROFILE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ProfileThinking = typeof PROFILE_THINKING_LEVELS[number];

const Name = Type.String({ minLength: 1, maxLength: 80 });
// Los IDs de catálogo son opacos; por ejemplo, el ID de un modelo de OpenRouter trae barras.
const ModelId = Type.Object({
	provider: Type.String({ minLength: 1, maxLength: 120, pattern: "^[a-zA-Z0-9._-]+$" }),
	id: Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\s\\x00-\\x1f\\x7f-\\x9f]+$" }),
}, { additionalProperties: false });
export type ProfileModelId = Static<typeof ModelId>;
// Una celda de la tabla: el modelo y, si se eligió, su effort. Sin `thinking`, hereda el del orquestador o el de la sesión.
// Literales escritos: un `map` sobre los niveles pierde el tipo estático de la unión.
const Thinking = Type.Union([Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")]);
const Cell = Type.Object({ ...ModelId.properties, thinking: Type.Optional(Thinking) }, { additionalProperties: false });
export type ProfileCell = Static<typeof Cell>;
// Si los niveles y el esquema se separan, esto deja de compilar.
PROFILE_THINKING_LEVELS satisfies readonly Static<typeof Thinking>[];
/** La clave de una fila, en texto: un rol (`implementer`), un step (`smoke`) o un lente de un step (`pr.security`).
 * Van en lower_snake_case; `reviewLocal` es la única del formato anterior que no lo cumple y sigue leyéndose. `orchestrator`
 * no va acá: es el modelo del chat y tiene su propio campo. */
export const PROFILE_ROW_KEY = "^(?!orchestrator$)(?:reviewLocal|[a-z][a-z0-9_]{0,63}(?:\\.[a-z][a-z0-9_]{0,63})?)$";
const Models = Type.Record(Type.String({ pattern: PROFILE_ROW_KEY }), Cell, { additionalProperties: false, maxProperties: 64 });
const Profile = Type.Object({ name: Name, orchestrator: Type.Optional(Cell), models: Models }, { additionalProperties: false });
export type ModelProfile = Static<typeof Profile>;
const Catalog = Type.Object({
	version: Type.Literal(1), defaultProfile: Type.Union([Type.Null(), Name]), profiles: Type.Array(Profile, { maxItems: 64 }),
}, { additionalProperties: false });
export type ProfileCatalog = Static<typeof Catalog>;

const visible = (value: string): boolean => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
/** La regla del nombre de un perfil, la misma para el formato y para la tabla: visible, sin espacios en los bordes y de hasta 80 caracteres. */
export const isProfileName = (name: string): boolean => Value.Check(Name, name) && !!name.trim() && name.trim() === name && visible(name);
const validProfileText = ({ name, orchestrator, models }: ModelProfile): boolean =>
	isProfileName(name) && [orchestrator, ...Object.values(models)].every(m => !m || visible(m.id));
/** Un identificador de catálogo que el formato local de perfiles admite. */
export const isProfileModelId = (provider: string, id: string): boolean => Value.Check(ModelId, { provider, id }) && visible(id);
export const profileCell = (profile: ModelProfile, row: string): ProfileCell | undefined => row === "orchestrator" ? profile.orchestrator : profile.models[row];
export const profileModelKey = (model: ProfileModelId): string => `${model.provider}/${model.id}`;

export function parseProfileCatalog(value: unknown): ProfileCatalog {
	if (!Value.Check(Catalog, value) || !value.profiles.every(validProfileText)) {
		throw new Error("Catálogo de perfiles inválido");
	}
	const names = new Set(value.profiles.map(p => p.name));
	if (names.size !== value.profiles.length || (value.defaultProfile !== null && !names.has(value.defaultProfile))) {
		throw new Error("Catálogo de perfiles inválido: nombres repetidos o perfil predeterminado inexistente");
	}
	return { ...value, profiles: value.profiles.map(withRowOrigins) };
}
