// Perillas unificadas del proceso (#115) que no son una elección por etapa: reglas, intentos, Land, comandos,
// quién revisa y Ship. Puras sobre ProcessConfig; cada aplicación devuelve una configuración validada.
import type { FoundationsRules } from "./foundations.ts";
import type { LifecycleConfig, LifecycleReviewProvider, LifecycleTarget } from "./lifecycle-schema.ts";
import { checkedProcess, type ProcessConfig } from "./process-config.ts";
import { LEGACY_ROUNDS_BEFORE_PR, processRules, type ProcessRules } from "./process-rules.ts";

export const readRules = (config: ProcessConfig): ProcessRules => processRules(config.foundations);
/** Dudas, Al rendirse y Acción incierta: se escriben las tres, así lo guardado no depende de un default. */
export function applyRules(original: ProcessConfig, change: Partial<FoundationsRules>): ProcessConfig {
	const config = checkedProcess(original), { dudas, rendirse, incierta } = processRules(config.foundations);
	config.foundations.reglas = { dudas, rendirse, incierta, ...change };
	return checkedProcess(config);
}

/** Las opciones de la pregunta de Intentos. */
export const ATTEMPT_OPTIONS: readonly number[] = Object.freeze([2, 3, 5, 10]);
/** Rondas de corrección post-PR de un lifecycle por defecto: el «después» de un repo sin Intentos. */
const LEGACY_ROUNDS_AFTER_PR = 2;
/** single: un solo número. split: hoy difieren antes y después del PR (por ejemplo, 3 antes / 2 después). */
export type AttemptsReading = { kind: "single"; value: number } | { kind: "split"; before: number; after: number };
export function readAttempts(config: ProcessConfig): AttemptsReading {
	const before = config.foundations.intentos ?? LEGACY_ROUNDS_BEFORE_PR;
	const after = config.lifecycle ? config.lifecycle.corrections.maxRounds : config.foundations.intentos ?? LEGACY_ROUNDS_AFTER_PR;
	return before === after ? { kind: "single", value: before } : { kind: "split", before, after };
}
export const attemptsLabel = (reading: AttemptsReading): string => reading.kind === "single" ? String(reading.value) : `${reading.before} antes / ${reading.after} después`;
/** El presupuesto deja de ser perilla: sale de Intentos. Con 2 da el default de siempre (12 intentos, 1 fix-forward, 2 h). */
export function derivedBudget(attempts: number): LifecycleConfig["budget"] {
	return { maxAttempts: 4 + 4 * attempts, maxFixForwardPRs: 1, activeSeconds: 3600 * attempts };
}
/** Un número para las vueltas antes del PR, las rondas de la Review, los reintentos de Ship y el presupuesto. */
export function applyAttempts(original: ProcessConfig, attempts: number): ProcessConfig {
	if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) throw new Error("Intentos: un entero de 1 a 10");
	const config = checkedProcess(original);
	config.foundations.intentos = attempts;
	if (config.lifecycle) {
		config.lifecycle.corrections.maxRounds = attempts;
		config.lifecycle.budget = derivedBudget(attempts);
		for (const target of config.lifecycle.ship.targets) target.maxRetries = attempts;
	}
	return checkedProcess(config);
}

/** Qué puede mergear OMI: sólo riesgo bajo · riesgo alto · riesgo alto aunque haya avisos de seguridad. */
export type LandAllowance = LifecycleConfig["land"]["maxRisk"];
export const readLandAllowance = (config: ProcessConfig): LandAllowance | null => config.lifecycle?.land.maxRisk ?? null;
export function applyLandAllowance(original: ProcessConfig, allowance: LandAllowance): ProcessConfig {
	const config = checkedProcess(original);
	if (!config.lifecycle) throw new Error("Land necesita el lifecycle: falta la base del repo");
	config.lifecycle.land.maxRisk = allowance;
	return checkedProcess(config);
}

/** rules: las reglas de confirmación valen · none: no preguntar ninguno (las reglas quedan guardadas, apagadas). */
export type CommandsChoice = "rules" | "none";
export const readCommands = (config: ProcessConfig): CommandsChoice => config.foundations.confirmar_apagado ? "none" : "rules";
/** `rules`: la lista editada («Cambiar reglas»); sin ella se conservan las guardadas. */
export function applyCommands(original: ProcessConfig, choice: CommandsChoice, rules?: readonly string[]): ProcessConfig {
	const config = checkedProcess(original);
	if (rules) config.foundations.confirmar = [...rules];
	if (choice === "none") config.foundations.confirmar_apagado = true; else delete config.foundations.confirmar_apagado;
	return checkedProcess(config);
}

/** Quién revisa. Personas en GitHub: los logins que tienen que aprobar. */
export function applyReviewProvider(original: ProcessConfig, provider: LifecycleReviewProvider): ProcessConfig {
	const config = checkedProcess(original);
	if (!config.lifecycle) throw new Error("La Review necesita el lifecycle: falta la base del repo");
	config.lifecycle.review.provider = structuredClone(provider);
	return checkedProcess(config);
}
export const applyGitHubReviewers = (config: ProcessConfig, logins: readonly string[]): ProcessConfig =>
	applyReviewProvider(config, { kind: "github", reviewers: [...new Set(logins.map((login) => login.trim()).filter(Boolean))] });
/** La espera de la Review, en segundos (20 min = 1200). */
export function applyReviewTimeout(original: ProcessConfig, seconds: number): ProcessConfig {
	const config = checkedProcess(original);
	if (!config.lifecycle) throw new Error("La Review necesita el lifecycle: falta la base del repo");
	config.lifecycle.review.timeoutSeconds = seconds;
	return checkedProcess(config);
}

/** Qué hace Ship si la entrega falla. Rollback pide el workflow que lo hace (sólo destinos GitHub Actions). */
export type ShipFailure = { action: "stop" } | { action: "fix-forward" } | { action: "rollback"; workflow?: { workflow: string; ref: string } };
function shipTargets(config: ProcessConfig): LifecycleTarget[] {
	if (!config.lifecycle || config.lifecycle.ship.status !== "configured") throw new Error("Ship sin destino configurado");
	return config.lifecycle.ship.targets;
}
/** El modo de la recuperación sigue al de la etapa Ship: una sola elección. */
export function applyShipFailure(original: ProcessConfig, failure: ShipFailure): ProcessConfig {
	const config = checkedProcess(original);
	for (const target of shipTargets(config)) {
		target.onFailure = { action: failure.action, mode: target.mode };
		if (failure.action !== "rollback" || target.provider.kind !== "gha") continue;
		const workflow = failure.workflow ?? target.provider.rollback;
		if (!workflow) throw new Error(`Rollback en ${target.id}: falta el workflow que lo hace`);
		target.provider.rollback = { workflow: workflow.workflow, ref: workflow.ref, contract: "omi-ship-v1" };
	}
	return checkedProcess(config);
}
/** Cómo comprueba la entrega: el recibo del proveedor (null) o un health check en `path` (por ejemplo /health). */
export function applyShipHealth(original: ProcessConfig, path: string | null): ProcessConfig {
	const config = checkedProcess(original);
	for (const target of shipTargets(config)) {
		if (path === null) delete target.evidence.health;
		else target.evidence.health = { path, status: 200 };
	}
	return checkedProcess(config);
}
/** Cuánto espera la entrega, en segundos (30 min = 1800). Los reintentos salen de Intentos. */
export function applyShipTimeout(original: ProcessConfig, seconds: number): ProcessConfig {
	const config = checkedProcess(original);
	for (const target of shipTargets(config)) target.timeoutSeconds = seconds;
	return checkedProcess(config);
}
