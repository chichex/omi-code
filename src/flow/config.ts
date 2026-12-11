// `.omi/flow.json` (#133): qué steps corre OMI Flow, con qué perillas y qué lentes. Lógica pura: valida, completa con
// el default y devuelve una forma normalizada. Leerlo de la base fijada vive en flow-file.ts.
// Afuera de `settings` sólo van `id`, `path` y `lenses`. Sin `path`, el step o el lente es de OMI.

export const OMI_STEPS = ["disambiguation", "triage", "plan", "implementation", "pr", "merge", "ship"] as const;
export type OmiStep = (typeof OMI_STEPS)[number];
export const OMI_LENSES = ["refuter", "consistency", "completeness", "security", "quality", "breaking_changes", "best_practices"] as const;
export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];
/** Qué es un step o un lente según su `path`; sin `path`, de OMI. */
export type FlowKind = "omi" | "sh" | "md" | "workflow";

export interface FlowLens { id: string; kind: FlowKind; path?: string }
/** Las perillas ya completadas. Cada step tiene sólo las que le corresponden. */
export interface FlowSettings {
	auto?: boolean;
	auto_review?: boolean; auto_fix?: boolean; max_rounds?: number;
	setup?: string[]; gates?: string[]; max_attempts?: number;
	method?: MergeMethod;
}
export interface FlowStep { id: string; kind: FlowKind; path?: string; settings: FlowSettings; lenses: FlowLens[] }
export interface FlowConfig { version: 1; confidence: { what: number; how: number }; steps: FlowStep[] }

export const DEFAULTS = { confidence: 80, max_rounds: 2, max_attempts: 3, method: "squash" } as const;

/** Sin archivo, esto. Todo pide confirmación. */
export const DEFAULT_FLOW_FILE = {
	version: 1,
	settings: { confidence: { what: 80, how: 80 } },
	steps: [
		{ id: "disambiguation" },
		{ id: "triage", settings: { auto: false } },
		{ id: "plan", settings: { auto: false, auto_review: false, auto_fix: false, max_rounds: 2 }, lenses: [{ id: "refuter" }, { id: "consistency" }, { id: "completeness" }, { id: "security" }] },
		{ id: "implementation", settings: { auto: false, setup: [], gates: [], max_attempts: 3 } },
		{ id: "pr", settings: { auto: false, auto_review: false, auto_fix: false, max_rounds: 2 }, lenses: [{ id: "consistency" }, { id: "quality" }, { id: "breaking_changes" }, { id: "best_practices" }, { id: "security" }] },
		{ id: "merge", settings: { auto: false, method: "squash" } },
		{ id: "ship", settings: { auto: false } },
	],
} as const;

export class FlowConfigError extends Error {
	readonly problems: readonly string[];
	constructor(problems: readonly string[]) {
		super(`.omi/flow.json no es válido:\n${problems.slice(0, 12).map((p) => `- ${p}`).join("\n")}${problems.length > 12 ? `\n- y ${problems.length - 12} más` : ""}`);
		this.name = "FlowConfigError"; this.problems = problems;
	}
}

const ID = /^[a-z][a-z0-9_]{0,63}$/;
const isOmiStep = (id: string): id is OmiStep => (OMI_STEPS as readonly string[]).includes(id);
const isOmiLens = (id: string) => (OMI_LENSES as readonly string[]).includes(id);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** La ruta de un step o lente propio dice qué es. Cualquier otra, undefined. */
export function pathKind(path: string): Exclude<FlowKind, "omi"> | undefined {
	if (!path || path.length > 300 || path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.split("/").some((part) => part === "" || part === "." || part === "..")) return undefined;
	if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return "workflow";
	if (path.endsWith(".sh")) return "sh";
	if (path.endsWith(".md")) return "md";
	return undefined;
}

/** Qué perillas acepta un step. Las de lentes, sólo si tiene lentes. */
function allowedSettings(step: { id: string; kind: FlowKind }, hasLenses: boolean): readonly (keyof FlowSettings)[] {
	if (step.kind === "omi" && step.id === "disambiguation") return [];
	const lens = hasLenses ? ["auto_review", "auto_fix", "max_rounds"] as const : [];
	if (step.kind === "omi" && step.id === "implementation") return ["auto", "setup", "gates", "max_attempts", ...lens];
	if (step.kind === "omi" && step.id === "merge") return ["auto", "method"];
	return ["auto", ...lens];
}
/** Sólo un step con un agente que corrija puede llevar lentes. */
const fixes = (step: { id: string; kind: FlowKind }) => step.kind === "md" || (step.kind === "omi" && ["plan", "implementation", "pr"].includes(step.id));

interface Context { problems: string[]; where: string }
function bool(value: unknown, key: string, c: Context): boolean {
	if (value === undefined) return false;
	if (typeof value !== "boolean") c.problems.push(`${c.where}: settings.${key} tiene que ser true o false`);
	return value === true;
}
function integer(value: unknown, key: string, fallback: number, max: number, c: Context): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) { c.problems.push(`${c.where}: settings.${key} tiene que ser un entero de 1 a ${max}`); return fallback; }
	return value;
}
function commands(value: unknown, key: string, c: Context): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 20 || value.some((item) => typeof item !== "string" || !item.trim() || item.length > 2000)) {
		c.problems.push(`${c.where}: settings.${key} tiene que ser una lista de hasta 20 comandos, cada uno un texto no vacío`); return [];
	}
	return value.map(String);
}

function settingsOf(raw: unknown, step: { id: string; kind: FlowKind }, hasLenses: boolean, c: Context): FlowSettings {
	if (raw !== undefined && !record(raw)) { c.problems.push(`${c.where}: settings tiene que ser un objeto`); return {}; }
	const given = raw ?? {}, allowed = allowedSettings(step, hasLenses);
	for (const key of Object.keys(given)) if (!(allowed as readonly string[]).includes(key)) c.problems.push(`${c.where}: settings.${key} no va en este step`);
	const out: FlowSettings = {};
	if (allowed.includes("auto")) out.auto = bool(given.auto, "auto", c);
	if (allowed.includes("auto_review")) {
		out.auto_review = bool(given.auto_review, "auto_review", c); out.auto_fix = bool(given.auto_fix, "auto_fix", c);
		out.max_rounds = integer(given.max_rounds, "max_rounds", DEFAULTS.max_rounds, 10, c);
	}
	if (allowed.includes("setup")) {
		out.setup = commands(given.setup, "setup", c); out.gates = commands(given.gates, "gates", c);
		out.max_attempts = integer(given.max_attempts, "max_attempts", DEFAULTS.max_attempts, 10, c);
	}
	if (allowed.includes("method")) {
		const method = given.method === undefined ? DEFAULTS.method : given.method;
		if (!(MERGE_METHODS as readonly unknown[]).includes(method)) c.problems.push(`${c.where}: settings.method tiene que ser squash, merge o rebase`);
		out.method = MERGE_METHODS.find((m) => m === method) ?? DEFAULTS.method;
	}
	return out;
}

function identity(raw: Record<string, unknown>, isOmi: (id: string) => boolean, what: "step" | "lente", c: Context): { id: string; kind: FlowKind; path?: string } | undefined {
	const id = raw.id;
	if (typeof id !== "string" || !ID.test(id)) { c.problems.push(`${c.where}: id tiene que estar en inglés y lower_snake_case`); return undefined; }
	if (raw.path === undefined) {
		if (!isOmi(id)) { c.problems.push(`${c.where}: «${id}» no es un ${what} de OMI y no tiene path`); return undefined; }
		return { id, kind: "omi" };
	}
	if (isOmi(id)) { c.problems.push(`${c.where}: «${id}» es un ${what} de OMI: uno propio lleva otro id`); return undefined; }
	const kind = typeof raw.path === "string" ? pathKind(raw.path) : undefined;
	if (!kind || typeof raw.path !== "string") { c.problems.push(`${c.where}: path tiene que ser una ruta relativa del repo, sin .. ni /, que termine en .sh o .md, o un .yml de .github/workflows/`); return undefined; }
	return { id, kind, path: raw.path };
}

function lensesOf(raw: unknown, step: { id: string; kind: FlowKind }, c: Context): FlowLens[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) { c.problems.push(`${c.where}: lenses tiene que ser una lista`); return []; }
	if (raw.length && !fixes(step)) c.problems.push(`${c.where}: este step no tiene un agente que corrija: no lleva lentes`);
	const lenses: FlowLens[] = [];
	raw.forEach((value, index) => {
		const where = `${c.where} lenses[${index}]`;
		if (!record(value)) { c.problems.push(`${where}: tiene que ser un objeto con id`); return; }
		for (const key of Object.keys(value)) if (key !== "id" && key !== "path") c.problems.push(`${where}: ${key} no va en un lente`);
		const lens = identity(value, isOmiLens, "lente", { ...c, where });
		if (!lens) return;
		// Un lente de workflow (#174) corre en las rondas de `pr`; en otro step llega con los lentes propios, en la Fase 6.
		if (lens.kind === "workflow" && !(step.kind === "omi" && step.id === "pr")) c.problems.push(`${where}: el lente ${lens.id} es un workflow y por ahora sólo vale en pr`);
		if (lenses.some((l) => l.id === lens.id)) c.problems.push(`${where}: el lente «${lens.id}» está repetido`);
		lenses.push(lens);
	});
	return lenses;
}

function stepOf(raw: unknown, index: number, problems: string[]): FlowStep | undefined {
	const c: Context = { problems, where: `steps[${index}]` };
	if (!record(raw)) { problems.push(`${c.where}: tiene que ser un objeto con id`); return undefined; }
	for (const key of Object.keys(raw)) if (!["id", "path", "settings", "lenses"].includes(key)) problems.push(`${c.where}: ${key} va dentro de settings o no existe`);
	const base = identity(raw, isOmiStep, "step", c);
	if (!base) return undefined;
	c.where = `${c.where} (${base.id})`;
	const lenses = lensesOf(raw.lenses, base, c);
	return { ...base, settings: settingsOf(raw.settings, base, lenses.length > 0, c), lenses };
}

function confidenceOf(raw: unknown, problems: string[]): FlowConfig["confidence"] {
	if (raw === undefined) return { what: DEFAULTS.confidence, how: DEFAULTS.confidence };
	if (!record(raw)) { problems.push("settings tiene que ser un objeto"); return { what: DEFAULTS.confidence, how: DEFAULTS.confidence }; }
	for (const key of Object.keys(raw)) if (key !== "confidence") problems.push(`settings.${key} no va arriba`);
	const confidence = raw.confidence === undefined ? {} : raw.confidence;
	if (!record(confidence)) { problems.push("settings.confidence tiene que ser un objeto con what y how"); return { what: DEFAULTS.confidence, how: DEFAULTS.confidence }; }
	for (const key of Object.keys(confidence)) if (key !== "what" && key !== "how") problems.push(`settings.confidence.${key} no existe`);
	const pct = (value: unknown, key: string) => {
		if (value === undefined) return DEFAULTS.confidence;
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) { problems.push(`settings.confidence.${key} tiene que ser un entero de 0 a 100`); return DEFAULTS.confidence; }
		return value;
	};
	return { what: pct(confidence.what, "what"), how: pct(confidence.how, "how") };
}

/** Un orden imposible o lo que falta. `disambiguation` va primero: crea el issue que usa el resto. */
function orderProblems(steps: readonly FlowStep[]): string[] {
	const problems: string[] = [], at = (id: OmiStep) => steps.findIndex((s) => s.kind === "omi" && s.id === id);
	for (const id of ["disambiguation", "implementation", "pr"] as const) if (at(id) < 0) problems.push(`falta el step ${id}`);
	if (at("disambiguation") > 0) problems.push("disambiguation va primero");
	const before = (a: OmiStep, b: OmiStep) => { if (at(a) >= 0 && at(b) >= 0 && at(a) > at(b)) problems.push(`${a} va antes de ${b}`); };
	before("triage", "plan"); before("plan", "implementation"); before("triage", "implementation");
	before("implementation", "pr"); before("pr", "merge"); before("merge", "ship");
	if (at("ship") >= 0 && at("merge") < 0) problems.push("ship exige merge");
	const pr = at("pr");
	steps.forEach((step, index) => {
		if (pr >= 0 && index < pr && step.kind === "workflow") problems.push(`${step.id}: un workflow no corre antes de pr: el código todavía no está en GitHub`);
	});
	return problems;
}

/** Valida y completa con el default. Un archivo inválido no corre: tira FlowConfigError con todos los problemas. */
export function parseFlowConfig(raw: unknown): FlowConfig {
	const problems: string[] = [];
	if (!record(raw)) throw new FlowConfigError(["tiene que ser un objeto JSON"]);
	for (const key of Object.keys(raw)) if (!["version", "settings", "steps"].includes(key)) problems.push(`${key} no va arriba: lo ajustable va en settings`);
	if (raw.version !== 1) problems.push("version tiene que ser 1");
	const confidence = confidenceOf(raw.settings, problems);
	if (!Array.isArray(raw.steps)) throw new FlowConfigError([...problems, "steps tiene que ser una lista"]);
	const steps = raw.steps.flatMap((value, index) => stepOf(value, index, problems) ?? []);
	for (const [index, step] of steps.entries()) if (steps.findIndex((s) => s.id === step.id) !== index) problems.push(`el step «${step.id}» está repetido`);
	problems.push(...orderProblems(steps));
	if (problems.length) throw new FlowConfigError(problems);
	return { version: 1, confidence, steps };
}

export const defaultFlowConfig = (): FlowConfig => parseFlowConfig(structuredClone(DEFAULT_FLOW_FILE));
