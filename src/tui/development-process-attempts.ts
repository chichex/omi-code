// Bloque 4 · Intentos: un solo número para los rojos antes del PR, los hallazgos de la Review y los reintentos de
// operaciones que fallan. El presupuesto sale de este número. Si hoy difieren antes y después del PR, se muestra así.
import { applyAttempts, ATTEMPT_OPTIONS, attemptsLabel, readAttempts } from "../harness/process-knobs.ts";
import { askOne } from "./development-process-ask.ts";
import type { ProcessBlock } from "./development-process-draft.ts";

const DESCRIPTIONS: Record<number, string> = { 2: "Insiste poco: se rinde antes y gasta menos", 3: "Rojos antes del PR, hallazgos de la Review y operaciones que fallan", 5: "Más insistente; gasta más", 10: "El máximo" };
const KEEP = 0;

export const attemptsBlock: ProcessBlock = {
	label: "Intentos",
	unavailable: (_draft, facts) => facts.kbBlocked,
	today: ({ config }) => attemptsLabel(readAttempts(config)),
	async edit(draft, _facts, ask, title) {
		const reading = readAttempts(draft.config);
		const current = reading.kind === "single" ? { value: reading.value, label: String(reading.value), description: DESCRIPTIONS[reading.value] ?? "Los de hoy" }
			: { value: KEEP, label: attemptsLabel(reading), description: `Hoy: ${reading.before} vueltas con rojos antes del PR, ${reading.after} rondas de hallazgos después y ${reading.retries ? `${reading.retries} reintentos` : "ningún reintento"} de operaciones que fallan` };
		const chosen = await askOne(ask, title, {
			id: "intentos", header: "Intentos", question: "¿Cuántas veces intenta OMI arreglar algo antes de rendirse?",
			detail: "Un solo número para los rojos antes del PR, los hallazgos de la Review y los reintentos de operaciones que fallan. Al rendirse hace lo que elegiste en Autonomía.",
			choices: ATTEMPT_OPTIONS.map((value) => ({ label: String(value), description: DESCRIPTIONS[value] ?? `${value} intentos`, value })), current,
		});
		const unchanged = chosen === KEEP || reading.kind === "single" && chosen === reading.value;
		return unchanged ? draft : { ...draft, config: applyAttempts(draft.config, chosen) };
	},
};
