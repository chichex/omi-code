// Texto del resumen de #115: cada perilla con su valor en palabras, y sólo lo que cambió (viejo → nuevo). Sin I/O.
// Una sola escritura: composeProcessPerillas arma el documento de perillas con los dos bloques a la vez.
import { composePerillas } from "./foundations.ts";
import { composeLifecyclePerillas } from "./lifecycle-config.ts";
import { checkedProcess, PROCESS_STAGES, readStageChoice, type ProcessConfig, type ProcessStage, type StageReading } from "./process-config.ts";
import { attemptsLabel, readAttempts, readCommands, readLandAllowance, readRules } from "./process-knobs.ts";

export const STAGE_LABELS: Record<ProcessStage, string> = { arranque: "Arranque", receta: "Receta", push_pr: "Push y PR draft", review: "Review", fix: "Corrección", land: "Land", ship: "Ship" };
const CHOICES: Record<StageReading, string> = { auto: "Automático", ask: "Con tu sí", manual: "Manual", mixed: "Mixto" };
const DOUBTS = { preguntar: "Preguntarte", decidir: "Decidir solo y anotarlo en el PR" } as const;
const GIVE_UP = { frenar: "Frenar y preguntarte", seguir: "Seguir y anotarlo en el PR", seguir_salvo_security: "Seguir, salvo un blocker de security" } as const;
const UNCERTAIN = { frenar: "Frenar", repetir: "Asumir que falló y repetir" } as const;
const LAND = { low: "Sólo riesgo bajo", high: "Riesgo alto", "high-despite-warnings": "Riesgo alto aunque haya avisos de seguridad" } as const;
const FAILURE = { stop: "Frenar", rollback: "Rollback", "fix-forward": "Fix-forward" } as const;

export interface ProcessRow { id: string; label: string; value: string }
function reviewer(config: ProcessConfig): string {
	const provider = config.lifecycle?.review.provider;
	if (!provider) return "sin lifecycle";
	return provider.kind === "local" ? "Revisor local" : provider.kind === "github" ? `Personas en GitHub (${provider.reviewers.join(", ")})` : `GitHub Actions · ${provider.workflow}`;
}
function shipFailure(config: ProcessConfig): string {
	const actions = [...new Set(config.lifecycle?.ship.targets.map((target) => FAILURE[target.onFailure.action]) ?? [])];
	return actions.length ? actions.join(" / ") : "sin destino";
}
/** Todas las perillas que muestra el resumen, en el orden de los bloques. */
export function describeProcess(original: ProcessConfig): ProcessRow[] {
	const config = checkedProcess(original), rules = readRules(config), land = readLandAllowance(config);
	return [
		...PROCESS_STAGES.map((stage) => { const reading = readStageChoice(config, stage); return { id: `stage.${stage}`, label: `Autonomía · ${STAGE_LABELS[stage]}`, value: reading ? CHOICES[reading] : "sin lifecycle" }; }),
		{ id: "rules.dudas", label: "Autonomía · dudas", value: DOUBTS[rules.dudas] },
		{ id: "rules.rendirse", label: "Autonomía · al rendirse", value: GIVE_UP[rules.rendirse] },
		{ id: "rules.incierta", label: "Autonomía · acción incierta", value: UNCERTAIN[rules.incierta] },
		{ id: "commands", label: "Comandos · confirmación", value: readCommands(config) === "none" ? "No preguntar ninguno" : `Reglas (${config.foundations.confirmar.length})` },
		{ id: "review.provider", label: "Review · quién revisa", value: reviewer(config) },
		{ id: "attempts", label: "Intentos", value: attemptsLabel(readAttempts(config)) },
		{ id: "land.risk", label: "Land · riesgo", value: land ? LAND[land] : "sin lifecycle" },
		{ id: "land.method", label: "Land · método", value: config.lifecycle?.land.method ?? "sin lifecycle" },
		{ id: "ship.failure", label: "Ship · si falla", value: shipFailure(config) },
	];
}
/** Sólo lo que cambió, como «Land · riesgo: Sólo riesgo bajo → Riesgo alto aunque haya avisos de seguridad». Vacío: sin cambios. */
export function processChanges(before: ProcessConfig, after: ProcessConfig): string[] {
	const old = new Map(describeProcess(before).map((row) => [row.id, row.value]));
	return describeProcess(after).filter((row) => old.get(row.id) !== row.value).map((row) => `${row.label}: ${old.get(row.id)} → ${row.value}`);
}
/** El cuerpo de perillas con los dos bloques: un solo guardado en la KB. Lo ajeno al bloque conserva sus bytes. */
export function composeProcessPerillas(current: string | undefined, product: string, config: ProcessConfig): string {
	const checked = checkedProcess(config);
	const withFoundations = composePerillas(current, product, checked.repo, checked.foundations);
	return checked.lifecycle ? composeLifecyclePerillas(withFoundations, product, checked.repo, checked.lifecycle) : withFoundations;
}
