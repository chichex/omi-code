// El catálogo local de perfiles de modelos: qué perfiles hay, cuál es el predeterminado y qué modelo tiene cada fila.
// Una fila es el Orquestador (el modelo del chat) o un agente de OMI Flow, como el Implementador. Lo elegido en una fila
// que hoy no se muestra queda guardado para el step que la vuelva a usar.
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { OMI_LENSES } from "../flow/config.ts";

/** Una fila de la tabla: su clave de texto (`orchestrator`, `implementer`, `pr.security`) y cómo se llama en pantalla. */
export interface ProfileRowDef { key: string; label: string }
export const ORCHESTRATOR_ROW: ProfileRowDef = { key: "orchestrator", label: "Orquestador" };
/** El agente de `implementation` en OMI Flow (#133, Fase 1). */
export const IMPLEMENTER_ROW: ProfileRowDef = { key: "implementer", label: "Implementador" };
/** La exploración de `disambiguation` en OMI Flow (#133, Fase 4): lee el repo en la base fijada y dice qué partes toca el pedido. Vacía, usa el modelo del Orquestador. */
export const EXPLORER_ROW: ProfileRowDef = { key: "explorer", label: "Exploración" };
/** Los lentes de `pr` en OMI Flow (#133, Fase 3): los del default de `.omi/flow.json`. Cada uno tiene su fila `pr · <lens>`; sin
 * celda, el lente usa el modelo del Orquestador. */
export const PR_LENSES = ["consistency", "quality", "breaking_changes", "best_practices", "security"] as const;
export const PR_LENS_ROWS: readonly ProfileRowDef[] = PR_LENSES.map((lens) => ({ key: `pr.${lens}`, label: `pr · ${lens}` }));
/** El verificador de las rondas de `pr` (#150): junta los hallazgos repetidos de los lentes, revisa su severidad y descarta lo que el
 * material contradice. Fila nueva: no viene de ninguna vieja (no es un lente) y, vacía, usa el modelo del Orquestador. */
export const PR_VERIFIER_ROW: ProfileRowDef = { key: "pr.verificador", label: "pr · verificador" };
/** El Planificador de `plan` en OMI Flow (#133, Fase 5): una llamada aislada que lee el repo en la base fijada y escribe el plan. Vacía, usa el modelo del Orquestador. */
export const PLANNER_ROW: ProfileRowDef = { key: "planner", label: "Planificador" };
/** Los lentes de `plan` (#177): todos los que acepta `.omi/flow.json`, no sólo los del default. Cada uno tiene su fila `plan · <lens>`; sin celda, usa el modelo del Orquestador. */
export const PLAN_LENSES: readonly string[] = OMI_LENSES;
export const PLAN_LENS_ROWS: readonly ProfileRowDef[] = PLAN_LENSES.map((lens) => ({ key: `plan.${lens}`, label: `plan · ${lens}` }));
/** El verificador de las rondas de `plan` (#177): lo mismo que `pr · verificador`, sobre el plan. Fila nueva: no viene de ninguna vieja y, vacía, usa el modelo del Orquestador. */
export const PLAN_VERIFIER_ROW: ProfileRowDef = { key: "plan.verificador", label: "plan · verificador" };
/** Cada fila nueva de OMI Flow toma su valor de la vieja equivalente, así no hay que volver a elegir. Una vieja puede alimentar a
 * varias nuevas: se copia a todas de una vez y recién después se borra, así ninguna se queda sin su valor. Se mueve una sola vez:
 * si quedara, vaciar la nueva la volvería a copiar.
 * Ej.: `implement` (Implementar) → `implementer` (Implementador); `explore` (Explorar) → `explorer` (Exploración); `reviewLocal` (Review local) → `pr.security`, `pr.quality`…;
 * `plan` (Planificar) → `planner` (Planificador); `verify` (Verificar) → `plan.security`, `plan.completeness`… */
const ROW_ORIGINS: Readonly<Record<string, string>> = {
	implementer: "implement", [EXPLORER_ROW.key]: "explore", [PLANNER_ROW.key]: "plan",
	...Object.fromEntries(PR_LENS_ROWS.map((row) => [row.key, "reviewLocal"])), ...Object.fromEntries(PLAN_LENS_ROWS.map((row) => [row.key, "verify"])),
};
/** Filas que ya no existen: «Clasificar» (`classify`) la hace el Orquestador en el triage. Si un perfil la tiene, se borra al leerlo. */
const RETIRED_ROWS: readonly string[] = ["classify"];
function withRowOrigins(profile: ModelProfile): ModelProfile {
	const models = { ...profile.models }, moved = new Set<string>();
	for (const [row, origin] of Object.entries(ROW_ORIGINS)) {
		const old = profile.models[origin];
		if (old === undefined) continue;
		if (models[row] === undefined) models[row] = old;
		moved.add(origin);
	}
	for (const origin of [...moved, ...RETIRED_ROWS]) delete models[origin];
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
/** Cuántas filas guarda un perfil escrito en el formato anterior, el que todavía tiene alguna fila vieja (`ROW_ORIGINS` o `RETIRED_ROWS`): como mucho. Se valida antes de migrar. */
const MAX_ROWS = 128;
/** Las filas viejas: lo que `withRowOrigins` mueve o borra. Un perfil que tiene alguna está en el formato anterior; uno que no, ya está migrado. */
const LEGACY_ROWS: ReadonlySet<string> = new Set([...Object.values(ROW_ORIGINS), ...RETIRED_ROWS]);
/** Cuánto puede crecer un perfil al migrar, como mucho: una fila vieja que alimenta a N nuevas se borra y deja N, así que suma N - 1 (`verify` → siete `plan · <lente>`: 6; `reviewLocal` → cinco
 * `pr · <lente>`: 4). Se deriva de `ROW_ORIGINS`: una fila nueva que se agregue ahí lo sube sola. */
const MIGRATION_GROWTH = [...Object.values(ROW_ORIGINS).reduce((counts, origin) => counts.set(origin, (counts.get(origin) ?? 0) + 1), new Map<string, number>()).values()].reduce((total, count) => total + count - 1, 0);
/** Cuántas filas guarda un perfil ya migrado, como mucho: lo que puede salir de uno válido de `MAX_ROWS` filas (128 + 10 = 138). Es lo que valida el formato nuevo: un perfil que `saveCatalog` guardó después de migrar
 * se vuelve a leer, sin migrarse de nuevo ni perder celdas. */
const MAX_MIGRATED_ROWS = MAX_ROWS + MIGRATION_GROWTH;
const Models = Type.Record(Type.String({ pattern: PROFILE_ROW_KEY }), Cell, { additionalProperties: false, maxProperties: MAX_MIGRATED_ROWS });
/** El perfil no pasa de las filas que le corresponden: `MAX_ROWS` si es del formato anterior (alguna fila vieja), `MAX_MIGRATED_ROWS` si ya está migrado. */
const withinRows = ({ models }: ModelProfile): boolean => {
	const rows = Object.keys(models);
	return rows.length <= (rows.some((row) => LEGACY_ROWS.has(row)) ? MAX_ROWS : MAX_MIGRATED_ROWS);
};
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
	if (!Value.Check(Catalog, value) || !value.profiles.every(validProfileText) || !value.profiles.every(withinRows)) {
		throw new Error("Catálogo de perfiles inválido");
	}
	const names = new Set(value.profiles.map(p => p.name));
	if (names.size !== value.profiles.length || (value.defaultProfile !== null && !names.has(value.defaultProfile))) {
		throw new Error("Catálogo de perfiles inválido: nombres repetidos o perfil predeterminado inexistente");
	}
	return { ...value, profiles: value.profiles.map(withRowOrigins) };
}
