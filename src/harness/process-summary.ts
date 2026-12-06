// Texto del resumen de #115: cada perilla con su valor en palabras, y sólo lo que cambió (viejo → nuevo). Sin I/O.
// Una sola escritura: composeProcessPerillas arma el documento de perillas con los dos bloques a la vez.
// Los nombres de cada valor son también las opciones de /omi-foundations: la pregunta y el resumen dicen lo mismo.
import { composePerillas } from "./foundations.ts";
import { composeLifecyclePerillas, type LifecycleTarget } from "./lifecycle-config.ts";
import type { LifecycleReviewProvider } from "./lifecycle-schema.ts";
import { checkedProcess, PROCESS_STAGES, readStageChoice, type ProcessConfig, type ProcessStage, type StageReading } from "./process-config.ts";
import { attemptsLabel, readAttempts, readCommands, readLandAllowance, readRules } from "./process-knobs.ts";

export const STAGE_LABELS: Record<ProcessStage, string> = { arranque: "Arranque", receta: "Receta", push_pr: "Push y PR draft", review: "Review", fix: "Corrección", land: "Land", ship: "Ship" };
export const CHOICE_LABELS = { auto: "Automático", ask: "Con tu sí", manual: "Manual", mixed: "Mixto" } as const satisfies Record<StageReading, string>;
// El orden es el de las opciones en /omi-foundations: de menos a más autonomía.
export const DOUBT_LABELS = { preguntar: "Preguntarte", decidir_tras_receta: "Preguntar hasta aprobar la receta, decidir después", decidir: "Decidir solo y anotarlo en el PR" } as const;
export const GIVE_UP_LABELS = { frenar: "Frenar y preguntarte", seguir: "Seguir y anotarlo en el PR", seguir_salvo_security: "Seguir, salvo un blocker de security" } as const;
export const UNCERTAIN_LABELS = { frenar: "Frenar", repetir: "Asumir que falló y repetir" } as const;
export const LAND_LABELS = { low: "Sólo riesgo bajo", high: "Riesgo alto", "high-despite-warnings": "Riesgo alto aunque haya avisos de seguridad" } as const;
export const METHOD_LABELS = { squash: "Squash", merge: "Merge commit", rebase: "Rebase" } as const;
export const FAILURE_LABELS = { stop: "Frenar", rollback: "Rollback", "fix-forward": "Fix-forward" } as const;
export const MODEL_LABELS = { "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-fable-5-1": "Fable 5.1", "claude-haiku-4-5": "Haiku 4.5" } as const;
export const SHIP_STATUS_LABELS = { unconfigured: "Sin configurar", manual: "Manual (la declarás vos)", "not-applicable": "Este repo no necesita Ship" } as const;
/** Una espera en minutos: 1200 s son «20 min». */
export const minutes = (seconds: number): string => `${Math.round(seconds / 60)} min`;
export interface ProcessRow { id: string; label: string; value: string }
/** El workflow sin `.github/workflows/`, como lo ofrece el bloque Review: «claude-review.yml». */
export const reviewWorkflowName = (workflow: string): string => workflow.replace(/^\.github\/workflows\//, "");
/** Quién revisa, en palabras. Una sola función: la puerta del bloque Review, el resumen del cambio y la pestaña OMI dicen
 * lo mismo. Ejemplo: «GitHub Actions · claude-review.yml@main · modelo: Opus 5.5 · esfuerzo: xhigh». */
export function reviewerText(provider: LifecycleReviewProvider): string {
	switch (provider.kind) {
		case "local": return "Revisor local";
		case "github": return `Personas en GitHub (${provider.reviewers.join(", ")})`;
		case "gha": return `GitHub Actions · ${reviewWorkflowName(provider.workflow)}@${provider.ref} · modelo: ${provider.model ? MODEL_LABELS[provider.model] : "default del workflow"} · esfuerzo: ${provider.effort ?? "default del workflow"}`;
		default: { const unhandled: never = provider; throw new Error(`Revisor desconocido: ${JSON.stringify(unhandled)}`); }
	}
}
/** El destino en palabras: GitHub Actions con su workflow y si dispara u observa, u OMI con servicio y ambiente. */
export function targetLabel(target: LifecycleTarget): string {
	const provider = target.provider;
	if (provider.kind === "omi") return `OMI · ${provider.service} · ${provider.environment}`;
	return `GitHub Actions · ${provider.workflow} · ${provider.mode === "dispatch" ? "dispara" : "observa"}`;
}
/** Un valor por destino; varios distintos se separan con « / ». Sin destinos, el estado de Ship. */
function perTarget(config: ProcessConfig, value: (target: LifecycleTarget) => string): string {
	const ship = config.lifecycle?.ship;
	if (!ship) return "sin lifecycle";
	if (ship.status !== "configured") return SHIP_STATUS_LABELS[ship.status];
	return [...new Set(ship.targets.map(value))].join(" / ");
}
/** Rollback dice con qué workflow, si lo tiene: cambiarlo también es un cambio. */
const failure = (target: LifecycleTarget) => target.onFailure.action === "rollback" && target.provider.kind === "gha" && target.provider.rollback ? `${FAILURE_LABELS.rollback} (${target.provider.rollback.workflow})` : FAILURE_LABELS[target.onFailure.action];
const verification = (target: LifecycleTarget) => target.evidence.health ? `Health check ${target.evidence.health.path}` : "Recibo del proveedor";
/** Todas las perillas que muestra el resumen, en el orden de los bloques. */
export function describeProcess(original: ProcessConfig): ProcessRow[] {
	const config = checkedProcess(original), rules = readRules(config), land = readLandAllowance(config), lifecycle = config.lifecycle;
	return [
		...PROCESS_STAGES.map((stage) => { const reading = readStageChoice(config, stage); return { id: `stage.${stage}`, label: `Autonomía · ${STAGE_LABELS[stage]}`, value: reading ? CHOICE_LABELS[reading] : "sin lifecycle" }; }),
		{ id: "rules.dudas", label: "Autonomía · dudas", value: DOUBT_LABELS[rules.dudas] },
		{ id: "rules.rendirse", label: "Autonomía · al rendirse", value: GIVE_UP_LABELS[rules.rendirse] },
		{ id: "rules.incierta", label: "Autonomía · acción incierta", value: UNCERTAIN_LABELS[rules.incierta] },
		{ id: "commands", label: "Comandos · confirmación", value: readCommands(config) === "none" ? "No preguntar ninguno" : `Reglas (${config.foundations.confirmar.length})` },
		{ id: "commands.rules", label: "Comandos · reglas", value: config.foundations.confirmar.join(", ") || "ninguna" },
		{ id: "review.provider", label: "Review · quién revisa", value: lifecycle ? reviewerText(lifecycle.review.provider) : "sin lifecycle" },
		{ id: "review.timeout", label: "Review · espera", value: lifecycle ? minutes(lifecycle.review.timeoutSeconds) : "sin lifecycle" },
		{ id: "attempts", label: "Intentos", value: attemptsLabel(readAttempts(config)) },
		{ id: "land.risk", label: "Land · riesgo", value: land ? LAND_LABELS[land] : "sin lifecycle" },
		{ id: "land.method", label: "Land · método", value: lifecycle ? METHOD_LABELS[lifecycle.land.method] : "sin lifecycle" },
		{ id: "land.checks", label: "Land · checks extra", value: lifecycle ? lifecycle.land.requiredChecks.map((check) => check.context).join(", ") || "ninguno" : "sin lifecycle" },
		{ id: "ship.target", label: "Ship · destino", value: perTarget(config, targetLabel) },
		{ id: "ship.verify", label: "Ship · comprueba", value: perTarget(config, verification) },
		{ id: "ship.failure", label: "Ship · si falla", value: perTarget(config, failure) },
		{ id: "ship.timeout", label: "Ship · espera", value: perTarget(config, (target) => minutes(target.timeoutSeconds)) },
	];
}
/** Sólo lo que cambió, como «Land · riesgo: Sólo riesgo bajo → Riesgo alto aunque haya avisos de seguridad». Vacío: sin cambios. */
export function processChanges(before: ProcessConfig, after: ProcessConfig): string[] {
	const old = new Map(describeProcess(before).map((row) => [row.id, row.value]));
	return describeProcess(after).filter((row) => old.get(row.id) !== row.value).map((row) => `${row.label}: ${old.get(row.id)} → ${row.value}`);
}
/** El cuerpo de perillas con los dos bloques: un solo guardado en la KB. Lo ajeno al bloque conserva sus bytes.
 * `repairInvalid`: Guardar reemplaza un bloque de Foundations inválido que la persona abrió para corregir. */
export function composeProcessPerillas(current: string | undefined, product: string, config: ProcessConfig, options?: { repairInvalid?: boolean }): string {
	const checked = checkedProcess(config);
	const withFoundations = composePerillas(current, product, checked.repo, checked.foundations, options);
	return checked.lifecycle ? composeLifecyclePerillas(withFoundations, product, checked.repo, checked.lifecycle) : withFoundations;
}
