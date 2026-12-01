// Bloque 5 · Land: qué puede mergear OMI, cómo mergea (sólo los métodos que permite la rama) y qué checks extra
// tienen que estar en verde (los vistos en el último PR). La base sale de origin/HEAD: se muestra, no se pregunta.
// Leer GitHub es sólo lectura; si falla, se ofrecen todos los métodos y los checks de hoy.
import { applyLandAllowance, applyLandMethod, applyRequiredChecks } from "../harness/process-knobs.ts";
import { LAND_LABELS, METHOD_LABELS } from "../harness/process-summary.ts";
import { askAll, askMany, type Ask, type Choice } from "./development-process-ask.ts";
import type { LandMethod, ProcessBlock, ProcessDraft, ProcessFacts, RequiredCheck } from "./development-process-draft.ts";

const RISK = { low: "Un cambio de riesgo alto frena en Land y te espera", high: "Mergea también riesgo alto, salvo que haya avisos de seguridad", "high-despite-warnings": "Mergea igual y deja los avisos de seguridad en el PR" } as const;
const METHODS = { squash: "Un solo commit en la base", merge: "Conserva los commits del PR", rebase: "Reaplica los commits sobre la base" } as const;
const checkLabel = (check: RequiredCheck) => check.context;
const checkKey = (check: RequiredCheck) => JSON.stringify([check.context, check.appId]);

async function editLand(draft: ProcessDraft, facts: ProcessFacts, ask: Ask, title: string): Promise<ProcessDraft> {
	const land = draft.config.lifecycle?.land;
	if (!land) throw new Error("Land necesita el lifecycle; no se guardó nada.");
	const [allowed, seen] = await Promise.all([facts.github.methods(), facts.github.checks()]);
	const risks = (Object.keys(LAND_LABELS) as (keyof typeof LAND_LABELS)[]).map((value): Choice<typeof value> => ({ label: LAND_LABELS[value], description: RISK[value], value }));
	const methods = (allowed ?? ["squash", "merge", "rebase"]).map((value): Choice<LandMethod> => ({ label: METHOD_LABELS[value], description: METHODS[value], value }));
	const allowedNote = allowed ? `Sólo aparecen los métodos que permite ${land.base}.` : "No se pudo leer qué métodos permite la rama: se muestran todos.";
	const [risk, method] = await askAll(ask, title, [
		{ id: "riesgo", header: "Riesgo", question: "¿Qué puede mergear OMI?", detail: `La base sale de origin/HEAD: ${land.base}.`, choices: risks, current: { value: land.maxRisk, label: LAND_LABELS[land.maxRisk], description: RISK[land.maxRisk] } },
		{ id: "metodo", header: "Método", question: "¿Cómo mergea?", detail: allowedNote, choices: methods,
			current: { value: land.method, label: METHOD_LABELS[land.method], description: allowed && !allowed.includes(land.method) ? "El de hoy; la rama ya no lo permite" : METHODS[land.method] } },
	] as const);
	let config = draft.config;
	if (risk !== land.maxRisk) config = applyLandAllowance(config, risk);
	if (method !== land.method) config = applyLandMethod(config, method);
	// Los de hoy y los vistos en el último PR, sin repetir. Sólo los checks con app: Land los exige por app.
	const known = new Map([...land.requiredChecks, ...seen ?? []].map((check) => [checkKey(check), check]));
	if (known.size) {
		const checks = [...known.values()];
		const labels = checks.map((check) => `${checkLabel(check)}${checks.filter((other) => other.context === check.context).length > 1 ? ` (app ${check.appId})` : ""}`);
		const picked = await askMany(ask, `${title} · Checks`, {
			id: "checks", header: "Checks", question: "¿Qué checks extra tienen que estar en verde, además de los de la rama protegida?",
			detail: `${seen ? "Los vistos en el último PR y los de hoy." : "No se pudo leer el último PR: se muestran los de hoy."} Sin marcar ninguno: ninguno extra.`,
			options: checks.map((check, i) => ({ label: labels[i]!, description: land.requiredChecks.some((item) => checkKey(item) === checkKey(check)) ? "Hoy se exige" : "Visto en el último PR" })),
			initial: checks.flatMap((check, i) => land.requiredChecks.some((item) => checkKey(item) === checkKey(check)) ? [labels[i]!] : []),
		});
		const required = checks.filter((_, i) => picked.includes(labels[i]!));
		if (JSON.stringify(required.map(checkKey).sort()) !== JSON.stringify(land.requiredChecks.map(checkKey).sort())) config = applyRequiredChecks(config, required);
	}
	return { ...draft, config };
}

export const landBlock: ProcessBlock = {
	label: "Land",
	unavailable: (draft, facts) => facts.kbBlocked ?? (draft.config.lifecycle ? undefined : facts.lifecycleBlocked ?? "falta el lifecycle"),
	today({ config }) {
		const land = config.lifecycle?.land;
		if (!land) return "sin lifecycle";
		const checks = land.requiredChecks.length ? `checks extra: ${land.requiredChecks.map(checkLabel).join(", ")}` : "sin checks extra";
		return `${LAND_LABELS[land.maxRisk].toLowerCase()} · ${METHOD_LABELS[land.method].toLowerCase()} · ${checks} · base ${land.base}`;
	},
	edit: (draft, facts, ask, title) => editLand(draft, facts, ask, title),
};
