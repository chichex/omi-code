// #115: el recorrido de /omi-foundations sobre el componente real de preguntas, sin Pi ni KB. El camino, la puerta de
// cada bloque, sus preguntas con el valor vigente primero y el resumen con sólo lo que cambió.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultLifecycleConfig, type LifecycleConfig } from "../src/harness/lifecycle-config.ts";
import type { LifecycleDetection } from "../src/harness/lifecycle-detect.ts";
import { applyPreset, applyStageChoice, readStageChoice } from "../src/harness/process-config.ts";
import { readAttempts, readRules } from "../src/harness/process-knobs.ts";
import { FlowCancelled } from "../src/tui/development-process-ask.ts";
import type { ProcessDraft } from "../src/tui/development-process-draft.ts";
import { runProcessFlow, type FlowResult } from "../src/tui/development-process-flow.ts";
import { draftOf, factsOf, keyIn, optionKey, REPO, scriptedAsk, type Shown } from "./helpers/process-flow.ts";
import type { QuestionBatch } from "../src/tui/questions/batch.ts";
import { KEYS, typed } from "./helpers/questions.ts";

const isGate = (screen: string) => / · hoy: /.test(screen) && /\b1\. Mantener\b/.test(screen);
const isPath = (screen: string) => /¿Cómo querés configurar OMI en este repo\?/.test(screen);
const isSummary = (title: string) => title.endsWith(" · Resumen");
const blockOf = (title: string) => / · \d\/7 (\S+)/.exec(title)?.[1];
type Keys = (screen: string, title: string, batch: QuestionBatch) => readonly string[] | undefined;
async function flow(keys: Keys, draft: ProcessDraft = draftOf(), facts = factsOf(), pending: string[] = []): Promise<{ result: FlowResult; shown: Shown[] }> {
	const { ask, shown } = scriptedAsk(keys);
	return { result: await runProcessFlow({ before: draft, facts, ask, pending }), shown };
}
/** En detalle: Cambiar los bloques de `change`, Mantener el resto; en el resumen, `summary` (por defecto 1, Guardar). */
function detail(change: Record<string, Keys> = {}, summary: Keys = () => ["1"]): Keys {
	return (screen, title, batch) => {
		if (isPath(screen)) return [optionKey(screen, /^Configurar en detalle/)];
		if (isSummary(title)) return summary(screen, title, batch);
		const block = blockOf(title);
		if (isGate(screen)) return [block && change[block] ? "2" : "1"];
		return block && change[block] ? change[block](screen, title, batch) : [KEYS.esc];
	};
}
const saved = (result: FlowResult) => { assert.equal(result.kind, "save"); assert.ok(result.kind === "save"); return result; };
const lifecycle = (change: (block: LifecycleConfig) => void) => { const block = defaultLifecycleConfig(REPO, "main"); change(block); return block; };
const enterAll = (): string[] => Array(6).fill(KEYS.enter);

test("process_flow: el camino vigente va primero; si es mixto, «Configurar en detalle» primero y sin marca", async () => {
	const mixed = draftOf(), auto = { ...mixed, config: applyPreset(mixed.config, "auto") }, ask = { ...mixed, config: applyPreset(mixed.config, "ask") }, end = { ...mixed, config: applyPreset(mixed.config, "end-to-end") };
	for (const [draft, first, tag] of [[mixed, "Configurar en detalle", ""], [auto, "Todo automático", " (actual)"], [ask, "Todo con tu sí", " (actual)"], [end, "De punta a punta", " (actual)"]] as const) {
		const { ask: scripted, shown: screens } = scriptedAsk(() => [KEYS.esc]);
		await assert.rejects(runProcessFlow({ before: draft, facts: factsOf(), ask: scripted, pending: [] }), FlowCancelled);
		const options = screens[0]!.batch.questions[0]!.options.map((option) => option.label);
		assert.equal(options[0], first); assert.equal(options.length, 4);
		assert.ok(screens[0]!.screens[0]!.includes(`1. ${first}${tag}`), screens[0]!.screens[0]);
	}
});

test("process_flow: camino rápido f → 2 → 1 deja todo en automático y va directo al resumen, sin otras preguntas", async () => {
	const before = draftOf();
	const { result, shown } = await flow((screen, title) => isPath(screen) ? ["2"] : isSummary(title) ? ["1"] : [KEYS.esc], before);
	assert.equal(shown.length, 2, "el camino y el resumen: nada más");
	const { draft, changes } = saved(result);
	assert.deepEqual(draft.config, applyPreset(before.config, "auto"));
	assert.ok(changes.includes("Land · riesgo: Sólo riesgo bajo → Riesgo alto aunque haya avisos de seguridad"), changes.join("\n"));
	assert.ok(changes.includes("Autonomía · dudas: Preguntarte → Decidir solo y anotarlo en el PR"));
	const summary = shown[1]!.screens[0]!;
	assert.match(summary, /Todo automático cambia esto:/); assert.match(summary, /Sin cambios: quién revisa, intentos, método, checks, destino de Ship y modelos\./);
	assert.match(summary, /1\. Guardar[\s\S]*2\. Configurar en detalle[\s\S]*3\. No guardar/, "desde un camino rápido, la segunda opción es en detalle");
});

test("process_flow: «De punta a punta» va junto a «Todo automático» y su resumen dice qué cambia", async () => {
	const before = draftOf();
	const { result, shown } = await flow((screen, title) => isPath(screen) ? [optionKey(screen, /^De punta a punta/)] : isSummary(title) ? ["1"] : [KEYS.esc], before);
	const labels = shown[0]!.batch.questions[0]!.options.map((option) => option.label);
	assert.deepEqual(labels, ["Configurar en detalle", "Todo automático", "De punta a punta", "Todo con tu sí"]);
	assert.equal(shown.length, 2, "el camino y el resumen: nada más");
	const { draft, changes } = saved(result);
	assert.deepEqual(draft.config, applyPreset(before.config, "end-to-end"));
	assert.ok(changes.includes("Autonomía · dudas: Preguntarte → Preguntar hasta aprobar la receta, decidir después"), changes.join("\n"));
	assert.ok(changes.includes("Autonomía · al rendirse: Frenar y preguntarte → Seguir, salvo un blocker de security"), changes.join("\n"));
	assert.match(shown[1]!.screens[0]!, /De punta a punta cambia esto:/);
});

test("process_flow: desde el resumen de un camino rápido, «Configurar en detalle» recorre los bloques con esos valores", async () => {
	let summaries = 0;
	const { result, shown } = await flow((screen, title) => {
		if (isPath(screen)) return [optionKey(screen, /^Todo con tu sí/)];
		if (isSummary(title)) return ++summaries === 1 ? ["2"] : ["1"];
		return isGate(screen) ? ["1"] : [KEYS.esc];
	});
	const gate = shown.find((item) => item.title.endsWith("1/7 Autonomía"))!.screens[0]!.replace(/\s+/g, " ");
	assert.match(gate, /Autonomía · hoy: con tu sí: Arranque, Receta, Push y PR draft, Review, Corrección, Land, Ship/, "la puerta muestra los valores del camino rápido");
	assert.equal(summaries, 2); assert.match(shown.at(-1)!.screens[0]!, /Esto cambia:/);
	assert.deepEqual(saved(result).draft.config, applyPreset(draftOf().config, "ask"));
});

test("process_flow: mantener todo son 7 Enter con el título de cada bloque y sale «Sin cambios», sin pedir Guardar", async () => {
	const { result, shown } = await flow((screen) => isPath(screen) ? ["1"] : [KEYS.enter]);
	assert.deepEqual(result, { kind: "unchanged" });
	assert.deepEqual(shown.map((item) => item.title), ["Foundations · acme/app", ...["1/7 Autonomía", "2/7 Comandos", "3/7 Review", "4/7 Intentos", "5/7 Land", "6/7 Ship", "7/7 Modelos"].map((where) => `Foundations · acme/app · ${where}`)]);
	assert.match(shown[5]!.screens[0]!, /Land · hoy: sólo riesgo bajo · squash · sin checks extra · base main/);
});

test("process_flow: cada pantalla marca el valor vigente «(actual)», nunca «(Recomendada)», y no usa la palabra «efecto»", async () => {
	const draft = { ...draftOf(null, lifecycle((block) => { block.land.requiredChecks = [{ context: "cierre", appId: 1 }]; })), allowed: ["git log"], profiles: { version: 1 as const, defaultProfile: "Rápido", profiles: [{ name: "Rápido", models: {} }] } };
	const { result, shown } = await flow((screen, title) => isPath(screen) ? ["1"] : isSummary(title) ? [KEYS.esc] : isGate(screen) ? ["2"] : enterAll(), draft);
	assert.deepEqual(result, { kind: "unchanged" }, "Enter mantiene cada valor");
	const screens = shown.flatMap((item) => item.screens);
	assert.ok(shown.filter((item) => !isGate(item.screens[0]!) && !isPath(item.screens[0]!)).length >= 10, "recorrió las preguntas de los bloques");
	assert.ok(screens.some((screen) => /\(actual\)/.test(screen))); assert.ok(!screens.some((screen) => /Recomendada/.test(screen)));
	assert.ok(!screens.some((screen) => /\befectos?\b/i.test(screen)), "cada opción dice la acción concreta");
	const stage = shown.find((item) => item.batch.questions.some((question) => question.id === "land"))!.batch.questions.find((question) => question.id === "land")!;
	assert.deepEqual(stage.options.map((option) => option.label), ["Manual", "Automático", "Con tu sí"]);
	assert.deepEqual(stage.options.map((option) => option.description), ["Se detiene; seguís con /omi-work land", "Mergea sin preguntarte", "Te pregunta antes de mergear"]);
	const start = shown.find((item) => item.batch.questions.some((question) => question.id === "arranque"))!.batch.questions.find((question) => question.id === "arranque")!;
	assert.deepEqual(start.options.map((option) => option.label), ["Automático", "Con tu sí"], "las etapas antes del PR no tienen manual");
});

test("process_flow: Autonomía aplica cada etapa con una sola elección; una etapa mixta ofrece mantenerla", async () => {
	const mixed = draftOf(null, lifecycle((block) => { block.land.mode = "auto"; }));
	assert.equal(readStageChoice(mixed.config, "land"), "mixed");
	const { result, shown } = await flow(detail({ Autonomía: (screen, title, batch) => {
		if (/· Etapas$/.test(title) && /Corrección/.test(screen.split("\n")[1] ?? "")) return [KEYS.right, optionKey(screen, /^Automático/), KEYS.enter, KEYS.enter, KEYS.enter];
		if (/· Etapas$/.test(title)) return [KEYS.enter, KEYS.enter, KEYS.enter, KEYS.enter, KEYS.enter];
		return [KEYS.enter, keyIn(batch, "rendirse", /^Seguir, salvo un blocker/), KEYS.enter, KEYS.enter];
	} }), mixed);
	const land = shown.flatMap((item) => item.batch.questions).find((question) => question.id === "land")!;
	assert.equal(land.options[0]!.label, "Mantener como está");
	const { draft } = saved(result);
	assert.equal(readStageChoice(draft.config, "land"), "auto");
	assert.deepEqual(draft.config.lifecycle, applyStageChoice(mixed.config, "land", "auto").lifecycle, "la continuidad y el modo de Land, juntos");
	assert.equal(readRules(draft.config).rendirse, "seguir_salvo_security");
});

test("process_flow: Intentos con valores distintos muestra «3 antes / 2 después · sin reintentos de operaciones (actual)» y un número vale para todo", async () => {
	const { result, shown } = await flow(detail({ Intentos: (screen) => [optionKey(screen, /^5$/)] }));
	const screen = shown.find((item) => item.batch.questions[0]?.id === "intentos")!.screens[0]!;
	assert.match(screen, /1\. 3 antes \/ 2 después · sin reintentos de operaciones \(actual\)/);
	assert.match(screen.replace(/\s+/g, " "), /Hoy: 3 vueltas con rojos antes del PR, 2 rondas de hallazgos después y ningún reintento de operaciones que fallan/);
	const { draft, changes } = saved(result);
	assert.deepEqual(readAttempts(draft.config), { kind: "single", value: 5 });
	assert.ok(changes.includes("Intentos: 3 antes / 2 después · sin reintentos de operaciones → 5"));
});

test("process_flow: Land ofrece sólo los métodos que permite la rama y los checks del último PR, en multiselección", async () => {
	const facts = factsOf({ github: { methods: async () => ["squash", "rebase"], checks: async () => [{ context: "claude-review", appId: 15368 }, { context: "cierre", appId: 15368 }] } });
	const { result, shown } = await flow(detail({ Land: (_screen, title, batch) => / · Checks$/.test(title) ? ["2", KEYS.enter] : [keyIn(batch, "riesgo", /^Riesgo alto$/), keyIn(batch, "metodo", /^Rebase/), KEYS.enter] }), draftOf(), facts);
	const methods = shown.flatMap((item) => item.batch.questions).find((question) => question.id === "metodo")!;
	assert.deepEqual(methods.options.map((option) => option.label), ["Squash", "Rebase"], "Merge commit no está permitido");
	const checks = shown.flatMap((item) => item.batch.questions).find((question) => question.id === "checks")!;
	assert.equal(checks.multiSelect, true); assert.deepEqual(checks.options.map((option) => option.label), ["claude-review", "cierre"]);
	const land = saved(result).draft.config.lifecycle!.land;
	assert.equal(land.maxRisk, "high"); assert.deepEqual(land.requiredChecks, [{ context: "cierre", appId: 15368 }]);
	assert.ok(saved(result).changes.includes("Land · checks extra: ninguno → cierre"));
});

const REVIEW_DETECTION: LifecycleDetection = { workflows: [{ file: "claude-review.yml", dispatch: true, release: false, contract: "omi-review-v1", tuning: { model: ["claude-sonnet-5-5", "claude-opus-5-5"], effort: ["high", "max"] } }], scripts: [], manifests: [], omi: null, skipped: [] };
test("process_flow: Review por GitHub Actions ofrece sólo el modelo y el esfuerzo que declara el workflow", async () => {
	const { result, shown } = await flow(detail({ Review: (_screen, title, batch) => / · GitHub Actions$/.test(title) ? [keyIn(batch, "modelo", /^Sonnet 5\.5/), keyIn(batch, "esfuerzo", /^max$/), KEYS.enter] : [keyIn(batch, "quien", /^GitHub Actions · claude-review\.yml/), KEYS.enter, KEYS.enter] }), draftOf(), factsOf({ detection: REVIEW_DETECTION }));
	const questions = shown.flatMap((item) => item.batch.questions);
	assert.deepEqual(questions.find((question) => question.id === "modelo")!.options.map((option) => option.label), ["Default del workflow", "Opus 5.5", "Sonnet 5.5"], "Fable no está en el workflow");
	assert.deepEqual(questions.find((question) => question.id === "esfuerzo")!.options.map((option) => option.label), ["Default del workflow", "high", "max"]);
	assert.deepEqual(questions.find((question) => question.id === "espera")!.options.map((option) => option.label), ["20 min", "10 min", "40 min", "60 min"]);
	assert.deepEqual(saved(result).draft.config.lifecycle!.review.provider, { kind: "gha", workflow: "claude-review.yml", ref: "main", contract: "omi-review-v1", model: "claude-sonnet-5-5", effort: "max" });
});

test("process_flow: Review por personas en GitHub pide quiénes aprueban", async () => {
	const { result } = await flow(detail({ Review: (screen, title, batch) => / · Personas$/.test(title) ? [optionKey(screen, /^Escribir otra respuesta/), ...typed("ada, grace"), KEYS.enter]
		: [keyIn(batch, "quien", /^Personas en GitHub/), keyIn(batch, "espera", /^40 min/), KEYS.enter] }));
	const review = saved(result).draft.config.lifecycle!.review;
	assert.deepEqual(review.provider, { kind: "github", reviewers: ["ada", "grace"] }); assert.equal(review.timeoutSeconds, 2400);
});

const SHIP_DETECTION: LifecycleDetection = { workflows: [{ file: "deploy.yml", dispatch: true, release: true, contract: null }, { file: "rollback.yml", dispatch: true, release: false, contract: null }], scripts: [], manifests: [], omi: null, skipped: [] };
test("process_flow: Ship configura un destino de GitHub Actions que dispara, con health check, rollback y espera", async () => {
	const keys: Keys = (screen, title) => {
		if (/¿Cómo se entrega después del merge\?/.test(screen)) return [optionKey(screen, /^Configurar destino/)];
		if (/ · Destino$/.test(title)) return [optionKey(screen, /^GitHub Actions · deploy\.yml/)];
		if (/ · Rollback$/.test(title)) return [optionKey(screen, /^rollback\.yml/)];
		// Disparo, Comprueba (escrito), Si falla y Espera, en pestañas.
		return [optionKey(screen, /^Disparar/), "2", ...typed("/health"), KEYS.enter, "2", "3", KEYS.enter];
	};
	const { result, shown } = await flow(detail({ Ship: keys }), draftOf(), factsOf({ detection: SHIP_DETECTION }));
	const questions = shown.flatMap((item) => item.batch.questions);
	assert.deepEqual(questions.find((question) => question.id === "entrega")!.options.map((option) => option.label), ["Sin configurar", "Configurar destino", "Manual (la declarás vos)", "Este repo no necesita Ship"]);
	assert.deepEqual(questions.find((question) => question.id === "espera" && question.question.includes("entrega"))!.options.map((option) => option.label), ["30 min", "15 min", "60 min"]);
	const { draft, changes } = saved(result), ship = draft.config.lifecycle!.ship;
	assert.equal(ship.status, "configured"); assert.ok(ship.status === "configured");
	const [target] = ship.targets;
	assert.deepEqual(target?.provider, { kind: "gha", workflow: "deploy.yml", ref: "main", mode: "dispatch", contract: "omi-ship-v1", rollback: { workflow: "rollback.yml", ref: "main", contract: "omi-ship-v1" } });
	assert.deepEqual(target?.evidence, { kind: "receipt", health: { path: "/health", status: 200 } });
	assert.deepEqual(target?.onFailure, { action: "rollback", mode: "ask" }); assert.equal(target?.timeoutSeconds, 3600); assert.equal(target?.mode, "ask", "el modo sale de la etapa Ship (hoy manual)");
	assert.ok(changes.includes("Ship · destino: Sin configurar → GitHub Actions · deploy.yml · dispara"), changes.join("\n"));
});

test("process_flow: Ship «Este repo no necesita Ship» y Manual dejan Ship sin destino", async () => {
	for (const [label, status] of [[/no necesita Ship/, "not-applicable"], [/^Manual/, "manual"]] as const) {
		const { result } = await flow(detail({ Ship: (screen) => [optionKey(screen, label)] }));
		assert.deepEqual(saved(result).draft.config.lifecycle!.ship, { status, targets: [] });
	}
});

test("process_flow: Modelos es una sola pregunta, el perfil por defecto; con más de 9 perfiles se pagina", async () => {
	const profiles = Array.from({ length: 12 }, (_, i) => ({ name: `Perfil ${String(i + 1).padStart(2, "0")}`, models: {} }));
	const draft = { ...draftOf(), profiles: { version: 1 as const, defaultProfile: null, profiles } };
	const { result, shown } = await flow(detail({ Modelos: (screen) => [optionKey(screen, /Más opciones/.test(screen) ? /^Más opciones/ : /^Perfil 12$/)] }), draft);
	const pages = shown.filter((item) => item.batch.questions[0]?.id === "perfil");
	assert.equal(pages.length, 2, "una sola pregunta, en dos páginas"); assert.ok(pages.every((page) => page.batch.questions[0]!.options.length <= 9), "cada página entra en las teclas 1–9");
	assert.ok(pages.every((page) => !page.batch.questions[0]!.options.some((option) => /Editar perfiles|Crear perfil/.test(option.label))), "crear y editar perfiles es de la tabla, no de Foundations");
	assert.match(pages[0]!.screens[0]!.replace(/\s+/g, " "), /tabla de Perfiles \(OMI › p\)/);
	assert.equal(saved(result).draft.profiles.defaultProfile, "Perfil 12");
	assert.deepEqual(saved(result).draft.profiles.profiles, profiles, "Foundations no toca los perfiles: sólo cuál es el predeterminado");
	assert.deepEqual(saved(result).changes.filter((line) => line.startsWith("Modelos")), ["Modelos · por defecto: ningún perfil → Perfil 12"]);
});

test("process_flow: sin perfiles, Modelos dice dónde se crean y «Cambiar» no pregunta nada", async () => {
	const { result, shown } = await flow((screen) => isGate(screen) ? ["2"] : [KEYS.enter], draftOf(), factsOf({ kbBlocked: "Sin KB" }));
	assert.deepEqual(result, { kind: "unchanged" });
	assert.equal(shown.length, 1, "sólo la puerta: no hay una pregunta con una sola respuesta posible");
	assert.match(shown[0]!.screens[0]!.replace(/\s+/g, " "), /Modelos · hoy: todavía no hay perfiles · se crean en la tabla de Perfiles \(OMI › p\)/);
});

test("process_flow: el resumen muestra sólo lo que cambió; «Volver a un bloque» lo cambia y vuelve al resumen", async () => {
	let round = 0;
	const { result, shown } = await flow((screen, title, batch) => {
		if (isPath(screen)) return ["1"];
		if (isSummary(title)) return ++round === 1 ? ["2"] : ["1"];
		if (/Volver a un bloque$/.test(title)) return [optionKey(screen, /^5\/7 Land/)];
		if (isGate(screen)) return [blockOf(title) === "Land" ? "2" : "1"];
		return round === 0 ? [keyIn(batch, "riesgo", /^Riesgo alto aunque/), KEYS.enter, KEYS.enter] : [KEYS.enter, keyIn(batch, "metodo", /^Rebase/), KEYS.enter];
	});
	const summaries = shown.filter((item) => isSummary(item.title)).map((item) => item.screens[0]!);
	assert.match(summaries[0]!, /Esto cambia:\s+Land · riesgo: Sólo riesgo bajo → Riesgo alto aunque haya avisos de seguridad\s+› 1\. Guardar/, "una sola línea: lo que cambió");
	assert.match(summaries[1]!, /Land · método: Squash → Rebase/);
	assert.deepEqual(saved(result).changes, ["Land · riesgo: Sólo riesgo bajo → Riesgo alto aunque haya avisos de seguridad", "Land · método: Squash → Rebase"]);
});

test("process_flow: Esc en cualquier pantalla corta el flujo; «No guardar» sale sin cambios", async () => {
	for (let at = 0; at < 12; at++) {
		let seen = 0;
		const keys: Keys = (screen, title) => seen++ === at ? [KEYS.esc] : isPath(screen) ? ["1"] : isSummary(title) ? ["1"] : isGate(screen) ? ["2"] : enterAll();
		await assert.rejects(flow(keys), FlowCancelled, `Esc en la pantalla ${at}`);
	}
	const { result } = await flow((screen, title) => isPath(screen) ? ["2"] : isSummary(title) ? ["3"] : [KEYS.esc]);
	assert.deepEqual(result, { kind: "discarded" });
});

test("process_flow: sin lifecycle (sin origin/HEAD) saltea Review, Land y Ship y los caminos rápidos tocan sólo Foundations", async () => {
	const notice = "Falta la rama base de origin (origin/HEAD): corré git remote set-head origin --auto";
	const draft = draftOf(null, null, null), facts = factsOf({ lifecycleBlocked: notice });
	const { result, shown } = await flow((screen) => isPath(screen) ? ["1"] : [KEYS.enter], draft, facts, []);
	assert.deepEqual(result, { kind: "unchanged" });
	assert.deepEqual(shown.slice(1).map((item) => blockOf(item.title)), ["Autonomía", "Comandos", "Intentos", "Modelos"]);
	const quick = await flow((screen, title) => isPath(screen) ? ["2"] : isSummary(title) ? ["1"] : [KEYS.esc], draft, facts);
	// Intentos no cambia: «repetir» hace que el «después» también cuente los reintentos, y el resumen lo dice.
	assert.ok(saved(quick.result).changes.every((line) => /^(Autonomía|Comandos)/.test(line) || line === "Intentos: 3 antes / 2 después · sin reintentos de operaciones → 3 antes / 2 después"), saved(quick.result).changes.join("\n"));
	assert.equal(saved(quick.result).draft.config.lifecycle, null);
});

test("process_flow: sin KB no hay camino: sólo el bloque Modelos", async () => {
	const { result, shown } = await flow(() => [KEYS.enter], draftOf(), factsOf({ kbBlocked: "Sin KB" }));
	assert.deepEqual(result, { kind: "unchanged" }); assert.deepEqual(shown.map((item) => item.title), ["Foundations · acme/app · 7/7 Modelos"]);
});

test("process_flow: lo pendiente (aceptar o crear un bloque) se muestra al comienzo y pide Guardar aunque nada cambie", async () => {
	const pending = ["Lifecycle · la revisión de la KB queda aceptada en esta máquina"];
	const { result, shown } = await flow((screen, title) => isPath(screen) ? ["1"] : isSummary(title) ? ["1"] : [KEYS.enter], draftOf(), factsOf(), pending);
	assert.match(shown[0]!.screens[0]!.replace(/\s+/g, " "), /Al guardar: Lifecycle · la revisión de la KB queda aceptada en esta máquina/);
	assert.match(shown.at(-1)!.screens[0]!, /Sin cambios en las perillas\. Guardar hace esto:/);
	assert.deepEqual(saved(result).changes, []);
});
