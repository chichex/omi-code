// Bloque 3 · Review: quién revisa el PR (revisor local, un workflow omi-review-v1 o personas en GitHub), con qué
// modelo y esfuerzo si es GitHub Actions, y cuánto espera. Sólo ofrece model/effort que el workflow declara: fijar un
// input que no acepta haría fallar el dispatch. Configurar no dispara nada.
import { REVIEW_CONTRACT } from "../harness/gha-review-contract.ts";
import type { ReviewTuning } from "../harness/lifecycle-detect.ts";
import { reviewCandidates } from "../harness/lifecycle-recommendations.ts";
import type { GhaReviewEffort, GhaReviewModel, LifecycleConfig, LifecycleReviewProvider } from "../harness/lifecycle-schema.ts";
import { applyReviewProvider, applyReviewTimeout } from "../harness/process-knobs.ts";
import { minutes, MODEL_LABELS } from "../harness/process-summary.ts";
import { askAll, askOne, type Ask, type Choice, type OneOf } from "./development-process-ask.ts";
import type { ProcessBlock, ProcessDraft, ProcessFacts } from "./development-process-draft.ts";

const LOCAL = "local", PEOPLE = "github";
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/;
const workflowName = (workflow: string) => workflow.replace(/^\.github\/workflows\//, "");
const ghaKey = (workflow: string) => `gha:${workflowName(workflow)}`;
const MODELS: readonly GhaReviewModel[] = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1"];
const EFFORTS: readonly GhaReviewEffort[] = ["high", "xhigh", "max"];
const DEFAULT = "Default del workflow";

function reviewerText(provider: LifecycleReviewProvider): string {
	if (provider.kind === "local") return "Revisor local";
	if (provider.kind === "github") return `Personas en GitHub (${provider.reviewers.join(", ")})`;
	return `GitHub Actions · ${workflowName(provider.workflow)} · modelo: ${provider.model ? MODEL_LABELS[provider.model] : "default del workflow"} · esfuerzo: ${provider.effort ?? "default del workflow"}`;
}
function reviewerPick(provider: LifecycleReviewProvider, facts: ProcessFacts, base: string): OneOf<string> {
	const candidates = reviewCandidates(facts.detection);
	const choices: Choice<string>[] = [
		{ label: "Revisor local", description: "Un revisor aislado sobre el diff fijo, sin workflow", value: LOCAL },
		...candidates.map(({ file }) => ({ label: `GitHub Actions · ${file}`, description: `Dispara ${file}@${base} por PR y valida su recibo ${REVIEW_CONTRACT}. Tiene que estar en ${base}`, value: ghaKey(file) })),
		{ label: "Personas en GitHub", description: "Espera la aprobación de los logins que elijas", value: PEOPLE },
	];
	const key = provider.kind === "gha" ? ghaKey(provider.workflow) : provider.kind === "github" ? PEOPLE : LOCAL;
	return { id: "quien", header: "Quién", question: "¿Quién revisa el PR?", choices, current: { value: key, label: provider.kind === "gha" ? `GitHub Actions · ${workflowName(provider.workflow)}` : provider.kind === "github" ? "Personas en GitHub" : "Revisor local", description: reviewerText(provider) } };
}
const minutesPick = (id: string, header: string, question: string, options: readonly number[], current: number): OneOf<number> => ({
	id, header, question, choices: options.map((value) => ({ label: `${value} min`, description: value === options[0] ? "La espera de siempre" : `Espera ${value} minutos`, value: value * 60 })),
	current: { value: current, label: minutes(current), description: "La espera de hoy" },
});

async function askLogins(ask: Ask, title: string, provider: LifecycleReviewProvider, repo: string): Promise<string[]> {
	const owner = repo.split("/")[0] ?? "";
	const parse = (text: string) => text.split(/[\s,]+/).filter(Boolean);
	const choices: Choice<string[]>[] = provider.kind !== "github" && LOGIN.test(owner) ? [{ label: owner, description: "El dueño del repo", value: [owner] }] : [];
	return askOne(ask, `${title} · Personas`, {
		id: "logins", header: "Aprueban", question: "¿Quiénes tienen que aprobar?", detail: "Escribí los logins de GitHub separados por coma. Ejemplo: ada, grace",
		choices, current: provider.kind === "github" ? { value: provider.reviewers, label: provider.reviewers.join(", "), description: "Los que aprueban hoy" } : undefined,
		free: { validate: (text) => { const logins = parse(text); return logins.length && logins.every((login) => LOGIN.test(login)) ? undefined : "Logins de GitHub separados por coma, por ejemplo ada, grace"; }, parse },
	});
}
/** Modelo y esfuerzo del workflow: sólo los valores que declara. Sin tuning conocido, se conservan los de hoy. */
async function askTuning(ask: Ask, title: string, workflow: string, tuning: ReviewTuning, kept: { model?: GhaReviewModel; effort?: GhaReviewEffort }): Promise<{ model?: GhaReviewModel; effort?: GhaReviewEffort }> {
	type Model = GhaReviewModel | "default"; type Effort = GhaReviewEffort | "default";
	const picks: OneOf<Model | Effort>[] = [];
	const models = MODELS.filter((model) => tuning.model.includes(model));
	if (models.length) picks.push({ id: "modelo", header: "Modelo", question: `¿Con qué modelo revisa ${workflow}?`, choices: [{ label: DEFAULT, description: "No fija model: el workflow usa su default", value: "default" }, ...models.map((model) => ({ label: MODEL_LABELS[model], description: `Fija model=${model}`, value: model }))],
		current: kept.model && tuning.model.includes(kept.model) ? { value: kept.model, label: MODEL_LABELS[kept.model], description: `Fija model=${kept.model}` } : { value: "default", label: DEFAULT, description: "No fija model" } } as OneOf<Model>);
	const efforts = EFFORTS.filter((effort) => tuning.effort.includes(effort));
	if (tuning.effort.length) picks.push({ id: "esfuerzo", header: "Esfuerzo", question: "¿Con qué esfuerzo?", choices: [{ label: DEFAULT, description: "No fija effort: el workflow usa su default", value: "default" }, ...efforts.map((effort) => ({ label: effort, description: `Fija effort=${effort}`, value: effort }))],
		current: kept.effort && tuning.effort.includes(kept.effort) ? { value: kept.effort, label: kept.effort, description: `Fija effort=${kept.effort}` } : { value: "default", label: DEFAULT, description: "No fija effort" } } as OneOf<Effort>);
	if (!picks.length) return {};
	const answers = await askAll(ask, `${title} · GitHub Actions`, picks);
	const model = picks.findIndex((pick) => pick.id === "modelo"), effort = picks.findIndex((pick) => pick.id === "esfuerzo");
	const chosenModel = model >= 0 ? answers[model] : "default", chosenEffort = effort >= 0 ? answers[effort] : "default";
	return { ...(chosenModel !== "default" ? { model: chosenModel as GhaReviewModel } : {}), ...(chosenEffort !== "default" ? { effort: chosenEffort as GhaReviewEffort } : {}) };
}

async function editReview(draft: ProcessDraft, facts: ProcessFacts, ask: Ask, title: string, lifecycle: LifecycleConfig): Promise<ProcessDraft> {
	const provider = lifecycle.review.provider, base = lifecycle.land.base;
	const [who, timeout] = await askAll(ask, title, [reviewerPick(provider, facts, base), minutesPick("espera", "Espera", "¿Cuánto espera la Review antes de darla por fallida?", [20, 10, 40, 60], lifecycle.review.timeoutSeconds)] as const);
	let next: LifecycleReviewProvider;
	if (who === LOCAL) next = { kind: "local" };
	else if (who === PEOPLE) next = { kind: "github", reviewers: [...new Set(await askLogins(ask, title, provider, facts.repo))] };
	else {
		const workflow = who.slice("gha:".length), same = provider.kind === "gha" && workflowName(provider.workflow) === workflow;
		const tuning = reviewCandidates(facts.detection).find((candidate) => candidate.file === workflow)?.tuning;
		const kept = same && provider.kind === "gha" ? { ...(provider.model ? { model: provider.model } : {}), ...(provider.effort ? { effort: provider.effort } : {}) } : {};
		const chosen = tuning ? await askTuning(ask, title, workflow, tuning, kept) : kept;
		next = { kind: "gha", workflow: same && provider.kind === "gha" ? provider.workflow : workflow, ref: same && provider.kind === "gha" ? provider.ref : base, contract: REVIEW_CONTRACT, ...chosen };
	}
	let config = JSON.stringify(next) === JSON.stringify(provider) ? draft.config : applyReviewProvider(draft.config, next);
	if (timeout !== lifecycle.review.timeoutSeconds) config = applyReviewTimeout(config, timeout);
	return { ...draft, config };
}

export const reviewBlock: ProcessBlock = {
	label: "Review",
	unavailable: (draft, facts) => facts.kbBlocked ?? (draft.config.lifecycle ? undefined : facts.lifecycleBlocked ?? "falta el lifecycle"),
	today: ({ config }) => config.lifecycle ? `${reviewerText(config.lifecycle.review.provider)} · espera ${minutes(config.lifecycle.review.timeoutSeconds)}` : "sin lifecycle",
	edit: (draft, facts, ask, title) => {
		if (!draft.config.lifecycle) throw new Error("La Review necesita el lifecycle; no se guardó nada.");
		return editReview(draft, facts, ask, title, draft.config.lifecycle);
	},
};
