// Configuración del proceso de punta a punta (#115): las dos mitades que hoy se guardan, juntas y en funciones puras.
// Dónde vive cada perilla (un solo Guardar escribe las dos con composeProcessPerillas):
// - Bloque de Foundations (omi-foundations): arranque, receta y push_pr; reglas de comandos y su apagado;
//   Dudas, Al rendirse y Acción incierta (`reglas`); Intentos antes del PR (`intentos`).
// - Bloque del lifecycle (omi-development-lifecycle): continuidad y modos de Review, Corrección, Land y Ship; la entrada
//   (derivada del push); quién revisa; rondas de corrección y presupuesto (derivados de Intentos); qué puede mergear; Ship.
// - Local, fuera de este módulo: comandos permitidos y perfiles de modelos.
// Sin I/O ni permisos: leer y aplicar nunca ejecuta nada.
import { checkBlock, DEFAULT_POLICY, type FoundationsBlock, type PolicyPoint } from "./foundations.ts";
import { checkLifecycleConfig, defaultLifecycleConfig, type LifecycleConfig } from "./lifecycle-config.ts";
import type { ContinuityMode } from "./lifecycle-schema.ts";
import { processRules } from "./process-rules.ts";

export type ProcessStage = PolicyPoint | "review" | "fix" | "land" | "ship";
export const PROCESS_STAGES: readonly ProcessStage[] = Object.freeze(["arranque", "receta", "push_pr", "review", "fix", "land", "ship"]);
/** auto: sin preguntarte · ask: con tu sí (uno solo) · manual: se detiene y seguís con /omi-work <etapa>. */
export type StageChoice = "auto" | "ask" | "manual";
/** mixed: las perillas de la etapa no coinciden entre sí. */
export type StageReading = StageChoice | "mixed";
export interface ProcessConfig { repo: string; foundations: FoundationsBlock; lifecycle: LifecycleConfig | null }
/** auto: Todo automático · end-to-end: De punta a punta · ask: Todo con tu sí. */
export type ProcessPreset = "auto" | "end-to-end" | "ask";

const FOUNDATIONS_STAGES: ReadonlySet<ProcessStage> = new Set(["arranque", "receta", "push_pr"]);
const isPolicyPoint = (stage: ProcessStage): stage is PolicyPoint => FOUNDATIONS_STAGES.has(stage);
/** Las opciones de la etapa: las tres de Foundations no tienen manual. */
export const stageChoices = (stage: ProcessStage): readonly StageChoice[] => isPolicyPoint(stage) ? ["auto", "ask"] : ["auto", "ask", "manual"];

function foundationsChecked(block: FoundationsBlock): FoundationsBlock {
	const checked = checkBlock(block);
	if ("reason" in checked) throw new Error(`Foundations inválido: ${checked.reason}`);
	return checked.block;
}
function lifecycleChecked(block: LifecycleConfig): LifecycleConfig {
	const checked = checkLifecycleConfig(block);
	if ("reason" in checked) throw new Error(`Lifecycle inválido: ${checked.reason}`);
	return checked.block;
}
/** Valida las dos mitades y que sean del mismo repo. Toda función que aplica devuelve una configuración validada. */
export function checkedProcess(config: ProcessConfig): ProcessConfig {
	const repo = config.repo.toLowerCase(), foundations = foundationsChecked(config.foundations), lifecycle = config.lifecycle && lifecycleChecked(config.lifecycle);
	if (foundations.repo !== repo || lifecycle && lifecycle.repo !== repo) throw new Error("Foundations y lifecycle tienen que ser del mismo repo");
	return { repo, foundations: structuredClone(foundations), lifecycle: lifecycle ? structuredClone(lifecycle) : null };
}
/** Sin Foundations aceptada rige el default (nada pregunta); sin lifecycle, queda null hasta tener la base. */
export function processConfig(repo: string, foundations?: FoundationsBlock | null, lifecycle?: LifecycleConfig | null): ProcessConfig {
	const owner = repo.toLowerCase();
	return checkedProcess({ repo: owner, foundations: foundations ?? { version: 2, repo: owner, confirmar: [], politica: { ...DEFAULT_POLICY } }, lifecycle: lifecycle ?? null });
}
/** Materializa los defaults del lifecycle con la base de `origin/HEAD`. Con lifecycle ya presente, no cambia nada. */
export function withLifecycleDefaults(config: ProcessConfig, base: string): ProcessConfig {
	return config.lifecycle ? checkedProcess(config) : checkedProcess({ ...config, lifecycle: defaultLifecycleConfig(config.repo, base) });
}

type LifecycleStage = Exclude<ProcessStage, PolicyPoint>;
const continuityOf = (lifecycle: LifecycleConfig) => lifecycle.continuity ?? { entry: "manual", review: "manual", fix: "manual", land: "manual", ship: "manual" } as const;
/** Los modos de efecto de la etapa: uno en Review/Corrección/Land; en Ship, el de cada destino y el de su recuperación. */
function effectModes(lifecycle: LifecycleConfig, stage: LifecycleStage): ("ask" | "auto")[] {
	switch (stage) {
		case "review": return [lifecycle.review.mode];
		case "fix": return [lifecycle.corrections.mode];
		case "land": return [lifecycle.land.mode];
		case "ship": return lifecycle.ship.targets.flatMap((target) => [target.mode, target.onFailure.mode]);
		default: { const unhandled: never = stage; throw new Error(`Etapa desconocida: ${String(unhandled)}`); }
	}
}
function lifecycleReading(continuity: ContinuityMode, modes: ("ask" | "auto")[]): StageReading {
	const effect = new Set(modes);
	if (effect.size > 1) return "mixed";
	const mode = [...effect][0];
	if (continuity === "manual") return mode === undefined || mode === "ask" ? "manual" : "mixed";
	return mode === undefined || mode === continuity ? continuity : "mixed";
}
/** La elección vigente de la etapa. null: la etapa es del lifecycle y el repo todavía no lo tiene. */
export function readStageChoice(config: ProcessConfig, stage: ProcessStage): StageReading | null {
	if (isPolicyPoint(stage)) return config.foundations.politica[stage];
	if (!config.lifecycle) return null;
	return lifecycleReading(continuityOf(config.lifecycle)[stage], effectModes(config.lifecycle, stage));
}
export function readAutonomy(config: ProcessConfig): Record<ProcessStage, StageReading | null> {
	return Object.fromEntries(PROCESS_STAGES.map((stage) => [stage, readStageChoice(config, stage)])) as Record<ProcessStage, StageReading | null>;
}
function setEffectModes(lifecycle: LifecycleConfig, stage: LifecycleStage, mode: "ask" | "auto"): void {
	if (stage === "review") lifecycle.review.mode = mode;
	else if (stage === "fix") lifecycle.corrections.mode = mode;
	else if (stage === "land") lifecycle.land.mode = mode;
	else for (const target of lifecycle.ship.targets) { target.mode = mode; target.onFailure.mode = mode; }
}
/** Aplica la elección. Push y PR deriva la entrada: con push auto adopta sola; con tu sí, el mismo sí del push alcanza.
 * Manual deja el efecto en ask: correr el comando a mano sigue mostrando qué hace. */
export function applyStageChoice(original: ProcessConfig, stage: ProcessStage, choice: StageChoice): ProcessConfig {
	if (!stageChoices(stage).includes(choice)) throw new Error(`La etapa ${stage} no admite ${choice}`);
	const config = checkedProcess(original);
	if (isPolicyPoint(stage)) {
		config.foundations.politica[stage] = choice === "auto" ? "auto" : "ask";
		if (stage === "push_pr" && config.lifecycle) config.lifecycle.continuity = { ...continuityOf(config.lifecycle), entry: "auto" };
		return checkedProcess(config);
	}
	if (!config.lifecycle) throw new Error("Esta etapa necesita el lifecycle: falta la base del repo (git remote set-head origin --auto)");
	config.lifecycle.continuity = { ...continuityOf(config.lifecycle), [stage]: choice };
	setEffectModes(config.lifecycle, stage, choice === "auto" ? "auto" : "ask");
	return checkedProcess(config);
}

// Las reglas de cada preset automático. De punta a punta es Todo automático con dos frenos: pregunta las dudas mientras se
// desambigua el pedido (hasta aprobar la receta) y un blocker de security frena al rendirse. Ej.: una inferencia de
// Resolver te pregunta; un pause de Implementar no.
const AUTO_RULES = {
	auto: { dudas: "decidir", rendirse: "seguir", incierta: "repetir" },
	"end-to-end": { dudas: "decidir_tras_receta", rendirse: "seguir_salvo_security", incierta: "repetir" },
} as const satisfies Record<Exclude<ProcessPreset, "ask">, NonNullable<FoundationsBlock["reglas"]>>;
/** Todo automático, De punta a punta y Todo con tu sí. No tocan quién revisa, los intentos, el método, los checks, el destino de Ship ni los modelos. */
export function applyPreset(original: ProcessConfig, preset: ProcessPreset): ProcessConfig {
	let config = checkedProcess(original);
	const choice: StageChoice = preset === "ask" ? "ask" : "auto";
	for (const stage of PROCESS_STAGES) if (isPolicyPoint(stage) || config.lifecycle) config = applyStageChoice(config, stage, choice);
	const foundations = config.foundations;
	if (preset !== "ask") {
		foundations.reglas = { ...AUTO_RULES[preset] };
		foundations.confirmar_apagado = true;
		if (config.lifecycle) {
			config.lifecycle.land.maxRisk = "high-despite-warnings";
			// Fix-forward sólo si hay Ship configurado: sin destinos no hay entrega que recuperar.
			for (const target of config.lifecycle.ship.targets) target.onFailure = { action: "fix-forward", mode: "auto" };
		}
	} else {
		foundations.reglas = { dudas: "preguntar", rendirse: "frenar", incierta: "frenar" };
		delete foundations.confirmar_apagado;
	}
	return checkedProcess(config);
}
// Sin reglas escritas valen las de siempre, que son las de «Todo con tu sí»: se comparan por lo que significan.
function explicitRules(config: ProcessConfig): ProcessConfig {
	const checked = checkedProcess(config), { dudas, rendirse, incierta } = processRules(checked.foundations);
	checked.foundations.reglas = { dudas, rendirse, incierta };
	return checked;
}
const same = (a: ProcessConfig, b: ProcessConfig) => JSON.stringify(explicitRules(a)) === JSON.stringify(explicitRules(b));
const PRESETS: readonly ProcessPreset[] = ["auto", "end-to-end", "ask"];
/** El camino vigente: el preset que no cambiaría nada. Si ninguno, mixed (va primero «Configurar en detalle»). */
export function readPreset(config: ProcessConfig): ProcessPreset | "mixed" {
	return PRESETS.find((preset) => same(applyPreset(config, preset), config)) ?? "mixed";
}
