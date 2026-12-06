// #115: el modelo del proceso. Elección por etapa en los dos sentidos, presets, reglas, intentos y compatibilidad
// con lo que ya está guardado en la KB.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { checkBlock, foundationsHash, parseFoundations, renderFoundationsBlock, type FoundationsBlock } from "../src/harness/foundations.ts";
import { defaultLifecycleConfig, defaultLifecycleTarget, lifecycleHash, parseLifecycleConfig, type LifecycleConfig } from "../src/harness/lifecycle-config.ts";
import { applyPreset, applyStageChoice, processConfig, readAutonomy, readPreset, readStageChoice, withLifecycleDefaults, type ProcessConfig } from "../src/harness/process-config.ts";
import { applyAttempts, applyCommands, applyGitHubReviewers, applyLandAllowance, applyRules, applyShipFailure, attemptsLabel, readAttempts, readCommands, readLandAllowance, readRules } from "../src/harness/process-knobs.ts";
import { composeProcessPerillas, describeProcess, processChanges, reviewerText } from "../src/harness/process-summary.ts";
import { reviewBlock } from "../src/tui/development-process-review.ts";
import type { ProcessFacts } from "../src/tui/development-process-draft.ts";
import { decidesAlone, LEGACY_RULES, operationRetries, processRules, type DoubtRule } from "../src/harness/process-rules.ts";
import { commandAuthorization } from "../src/harness/authorization.ts";
import { createWorkflow } from "../src/harness/state.ts";
import { sourceHash } from "../src/harness/model.ts";

const repo = "acme/app";
const foundations = (change: Partial<FoundationsBlock> = {}): FoundationsBlock => ({ version: 2, repo, confirmar: ["npm publish*"], politica: { arranque: "ask", receta: "ask", push_pr: "ask" }, ...change });
function shipTarget(): LifecycleConfig["ship"]["targets"][number] {
	const made = defaultLifecycleTarget({ id: "prod", provider: { kind: "gha", workflow: "deploy.yml", ref: "main", mode: "dispatch", contract: "omi-ship-v1" }, evidence: { kind: "receipt" } });
	assert.ok("target" in made); return made.target;
}
function lifecycle(change?: (block: LifecycleConfig) => void): LifecycleConfig {
	const block = defaultLifecycleConfig(repo, "main"); change?.(block); return block;
}
const withShip = (block: LifecycleConfig) => { block.ship = { status: "configured", targets: [shipTarget()] }; };
const config = (f = foundations(), l: LifecycleConfig | null = lifecycle()): ProcessConfig => processConfig(repo, f, l);

test("un bloque de Foundations guardado hoy conserva su hash y su texto: los campos nuevos son opcionales", () => {
	const old = foundations();
	// El hash de siempre: version, repo, confirmar ordenado y las tres políticas, sin campos nuevos.
	const legacy = createHash("sha256").update(JSON.stringify({ version: 2, repo, confirmar: ["npm publish*"], politica: old.politica })).digest("hex");
	assert.equal(foundationsHash(old), legacy);
	assert.doesNotMatch(renderFoundationsBlock(old), /reglas|intentos|confirmar_apagado/);
	const extended = foundations({ reglas: { dudas: "decidir", rendirse: "seguir", incierta: "repetir" }, intentos: 5, confirmar_apagado: true });
	assert.ok("block" in checkBlock(extended));
	const parsed = parseFoundations(renderFoundationsBlock(extended), repo);
	assert.equal(parsed.status, "valid");
	assert.deepEqual(parsed.status === "valid" && parsed.block, extended);
	assert.notEqual(foundationsHash(extended), legacy);
	assert.ok("reason" in checkBlock(foundations({ intentos: 11 })), "intentos tiene tope 10");
});

test("sin reglas guardadas rige lo de siempre: preguntar, frenar y no repetir", () => {
	assert.deepEqual(processRules(undefined), LEGACY_RULES);
	assert.deepEqual(processRules(foundations()), LEGACY_RULES);
	assert.deepEqual(readRules(applyRules(config(), { dudas: "decidir" })), { dudas: "decidir", rendirse: "frenar", incierta: "frenar", intentos: null });
});

test("Dudas por fase: decidir siempre decide, preguntar nunca y decidir_tras_receta sólo con la receta aprobada", () => {
	const rules = (dudas: DoubtRule) => ({ ...LEGACY_RULES, dudas });
	assert.deepEqual([decidesAlone(rules("decidir"), false), decidesAlone(rules("decidir"), true)], [true, true]);
	assert.deepEqual([decidesAlone(rules("preguntar"), false), decidesAlone(rules("preguntar"), true)], [false, false]);
	assert.deepEqual([decidesAlone(rules("decidir_tras_receta"), false), decidesAlone(rules("decidir_tras_receta"), true)], [false, true]);
	assert.equal(decidesAlone(LEGACY_RULES, true), false, "un repo sin configurar pregunta como siempre");
	assert.deepEqual(readRules(applyRules(config(), { dudas: "decidir_tras_receta" })).dudas, "decidir_tras_receta");
});

test("el mapeo de cada etapa a sus perillas, en los dos sentidos", () => {
	let c = config(foundations(), lifecycle(withShip));
	c = applyStageChoice(c, "arranque", "auto"); assert.equal(c.foundations.politica.arranque, "auto");
	c = applyStageChoice(c, "receta", "auto"); assert.equal(c.foundations.politica.receta, "auto");
	c = applyStageChoice(c, "push_pr", "ask");
	assert.equal(c.foundations.politica.push_pr, "ask");
	assert.equal(c.lifecycle?.continuity?.entry, "auto", "la entrada se deriva del push: el mismo sí alcanza");
	c = applyStageChoice(c, "review", "auto");
	assert.deepEqual([c.lifecycle?.continuity?.review, c.lifecycle?.review.mode], ["auto", "auto"]);
	c = applyStageChoice(c, "fix", "ask");
	assert.deepEqual([c.lifecycle?.continuity?.fix, c.lifecycle?.corrections.mode], ["ask", "ask"]);
	c = applyStageChoice(c, "land", "manual");
	assert.deepEqual([c.lifecycle?.continuity?.land, c.lifecycle?.land.mode], ["manual", "ask"], "manual: se detiene y el comando a mano pregunta");
	c = applyStageChoice(c, "ship", "auto");
	const target = c.lifecycle?.ship.targets[0];
	assert.deepEqual([c.lifecycle?.continuity?.ship, target?.mode, target?.onFailure.mode], ["auto", "auto", "auto"]);
	assert.deepEqual(readAutonomy(c), { arranque: "auto", receta: "auto", push_pr: "ask", review: "auto", fix: "ask", land: "manual", ship: "auto" });
	assert.throws(() => applyStageChoice(c, "arranque", "manual"), /no admite/);
});

test("perillas que no coinciden se leen como mixto; un lifecycle viejo sin continuidad, como manual", () => {
	const legacy = config(foundations(), lifecycle());
	assert.deepEqual(readAutonomy(legacy), { arranque: "ask", receta: "ask", push_pr: "ask", review: "manual", fix: "manual", land: "manual", ship: "manual" });
	const mixed = config(foundations(), lifecycle(block => { block.continuity = { entry: "auto", review: "auto", fix: "ask", land: "auto", ship: "auto" }; block.land.mode = "ask"; block.corrections.mode = "auto"; }));
	assert.equal(readStageChoice(mixed, "land"), "mixed");
	assert.equal(readStageChoice(mixed, "fix"), "mixed");
	assert.equal(readStageChoice(config(foundations(), null), "review"), null, "sin lifecycle la etapa no tiene valor");
	assert.throws(() => applyStageChoice(config(foundations(), null), "review", "auto"), /lifecycle/);
});

test("Todo automático fija exactamente la tabla y no toca revisor, intentos, método, checks, destino ni modelos", () => {
	const before = applyAttempts(config(foundations(), lifecycle(block => {
		withShip(block); block.land.method = "rebase"; block.land.requiredChecks = [{ context: "ci", appId: 1 }];
		block.review.provider = { kind: "github", reviewers: ["ada"] };
	})), 5);
	const after = applyPreset(before, "auto");
	assert.deepEqual(Object.values(readAutonomy(after)), Array(7).fill("auto"));
	assert.deepEqual(after.foundations.reglas, { dudas: "decidir", rendirse: "seguir", incierta: "repetir" });
	assert.equal(readCommands(after), "none");
	assert.deepEqual(after.foundations.confirmar, before.foundations.confirmar, "No preguntar ninguno apaga las reglas sin borrarlas");
	assert.equal(readLandAllowance(after), "high-despite-warnings");
	assert.deepEqual(after.lifecycle?.ship.targets[0]?.onFailure, { action: "fix-forward", mode: "auto" });
	assert.deepEqual(after.lifecycle?.review.provider, before.lifecycle?.review.provider);
	assert.deepEqual(readAttempts(after), readAttempts(before));
	assert.equal(after.lifecycle?.land.method, "rebase");
	assert.deepEqual(after.lifecycle?.land.requiredChecks, before.lifecycle?.land.requiredChecks);
	assert.deepEqual(after.lifecycle?.ship.targets[0]?.provider, before.lifecycle?.ship.targets[0]?.provider);
	assert.equal(readPreset(after), "auto");
	// Sin Ship configurado no hay destino que recuperar.
	assert.deepEqual(applyPreset(config(), "auto").lifecycle?.ship, config().lifecycle?.ship);
});

test("Todo con tu sí fija lo contrario y vuelve a encender las reglas de comandos", () => {
	const auto = applyPreset(config(foundations(), lifecycle(withShip)), "auto");
	const ask = applyPreset(auto, "ask");
	assert.deepEqual(Object.values(readAutonomy(ask)), Array(7).fill("ask"));
	assert.deepEqual(ask.foundations.reglas, { dudas: "preguntar", rendirse: "frenar", incierta: "frenar" });
	assert.equal(readCommands(ask), "rules");
	assert.equal(readLandAllowance(ask), "high-despite-warnings", "no toca qué puede mergear");
	assert.equal(readPreset(ask), "ask");
	assert.equal(readPreset(config()), "mixed", "un lifecycle por defecto está en manual: va primero Configurar en detalle");
});

// «De punta a punta»: Todo automático, pero pregunta las dudas hasta aprobar la receta y un blocker de security frena.
test("De punta a punta es Todo automático con dudas por fase y rendirse salvo security; se lee como ese preset y no como otro", () => {
	const before = config(foundations(), lifecycle(withShip));
	const end = applyPreset(before, "end-to-end"), auto = applyPreset(before, "auto");
	assert.deepEqual(Object.values(readAutonomy(end)), Array(7).fill("auto"));
	assert.deepEqual(end.foundations.reglas, { dudas: "decidir_tras_receta", rendirse: "seguir_salvo_security", incierta: "repetir" });
	assert.deepEqual({ ...end.foundations, reglas: null }, { ...auto.foundations, reglas: null }, "fuera de las reglas, lo mismo que Todo automático");
	assert.deepEqual(end.lifecycle, auto.lifecycle);
	assert.equal(readPreset(end), "end-to-end");
	assert.equal(readPreset(auto), "auto", "Todo automático no se confunde con el nuevo");
	assert.equal(readPreset(applyRules(end, { rendirse: "seguir" })), "mixed", "con una sola regla distinta es mixto");
	assert.equal(readPreset(applyRules(auto, { dudas: "decidir_tras_receta" })), "mixed");
	// Ida y vuelta por la KB: se guarda, se relee y sigue siendo el mismo preset.
	const body = composeProcessPerillas(undefined, "app", end);
	const parsed = parseFoundations(body, repo), stored = parseLifecycleConfig(body, repo);
	assert.ok(parsed.status === "valid" && stored.status === "valid");
	assert.equal(readPreset(processConfig(repo, parsed.block, stored.block)), "end-to-end");
	assert.ok(processChanges(auto, end).includes("Autonomía · dudas: Decidir solo y anotarlo en el PR → Preguntar hasta aprobar la receta, decidir después"), processChanges(auto, end).join("\n"));
});

test("Intentos: un número para antes y después del PR, presupuesto derivado; hoy se lee 3 antes / 2 después, sin reintentos", () => {
	const today = config(foundations(), lifecycle(withShip));
	assert.deepEqual(readAttempts(today), { kind: "split", before: 3, after: 2, retries: 0 });
	assert.equal(attemptsLabel(readAttempts(today)), "3 antes / 2 después · sin reintentos de operaciones", "sin reglas nuevas no repite nada: el bloque lo dice");
	const five = applyAttempts(today, 5);
	assert.deepEqual(readAttempts(five), { kind: "single", value: 5 });
	assert.equal(five.lifecycle?.corrections.maxRounds, 5);
	assert.deepEqual(five.lifecycle?.budget, { maxAttempts: 24, maxFixForwardPRs: 1, activeSeconds: 18000 });
	assert.equal(five.lifecycle?.ship.targets[0]?.maxRetries, 5, "los reintentos de Ship salen de Intentos");
	assert.deepEqual(applyAttempts(today, 2).lifecycle?.budget, defaultLifecycleConfig(repo, "main").budget, "con 2 da el presupuesto de siempre");
	const work = createWorkflow({ number: 1, title: "t", body: "b", url: `https://github.com/${repo}/issues/1`, hash: sourceHash("t", "b") }, { root: "/r", commonDir: "/r/.git", branch: "feat", baseCommit: "a".repeat(40) }, "w", "2026-12-01T00:00:00Z", 5);
	assert.equal(work.maxRounds, 5, "un trabajo nuevo toma los intentos antes del PR");
	assert.equal(createWorkflow(work.source, work.checkout, "w", "2026-12-01T00:00:00Z").maxRounds, 3);
});

test("Land, Review y Ship se escriben en el lifecycle", () => {
	assert.equal(readLandAllowance(applyLandAllowance(config(), "high")), "high");
	assert.deepEqual(applyGitHubReviewers(config(), ["ada", " grace ", "ada"]).lifecycle?.review.provider, { kind: "github", reviewers: ["ada", "grace"] });
	const ship = config(foundations(), lifecycle(withShip));
	const rollback = applyShipFailure(ship, { action: "rollback", workflow: { workflow: "rollback.yml", ref: "main" } });
	const target = rollback.lifecycle?.ship.targets[0];
	assert.equal(target?.onFailure.action, "rollback");
	assert.deepEqual(target?.provider.kind === "gha" && target.provider.rollback, { workflow: "rollback.yml", ref: "main", contract: "omi-ship-v1" });
	assert.throws(() => applyShipFailure(config(), { action: "fix-forward" }), /Ship/);
});

test("comandos: no preguntar ninguno corre sin pedir el sí aunque haya reglas", () => {
	const state = createWorkflow({ number: 1, title: "t", body: "b", url: `https://github.com/${repo}/issues/1`, hash: sourceHash("t", "b") }, { root: "/r", commonDir: "/r/.git", branch: "feat", baseCommit: "a".repeat(40) }, "w", "2026-12-01T00:00:00Z");
	const rules = foundations({ confirmar: ["npm publish*"] });
	assert.equal(commandAuthorization(state, "npm publish", { block: rules, accepted: true }), "ask");
	const off = applyCommands(config(rules), "none").foundations;
	assert.equal(commandAuthorization(state, "npm publish", { block: off, accepted: true }), "auto");
	assert.deepEqual(off.confirmar, ["npm publish*"]);
});

test("un solo Guardar: el documento de perillas lleva los dos bloques y el resumen sólo dice lo que cambió", () => {
	const before = config();
	const after = applyLandAllowance(applyPreset(before, "auto"), "high-despite-warnings");
	const body = composeProcessPerillas("# Perillas de app\n\nTexto humano.\n", "app", after);
	assert.match(body, /Texto humano\./);
	const f = parseFoundations(body, repo), l = parseLifecycleConfig(body, repo);
	assert.ok(f.status === "valid" && l.status === "valid");
	assert.equal(foundationsHash(f.block), foundationsHash(after.foundations));
	assert.equal(lifecycleHash(l.block), lifecycleHash(after.lifecycle!));
	const changes = processChanges(before, after);
	assert.ok(changes.includes("Land · riesgo: Sólo riesgo bajo → Riesgo alto aunque haya avisos de seguridad"), changes.join("\n"));
	assert.ok(changes.includes("Autonomía · Land: Manual → Automático"));
	assert.deepEqual(processChanges(after, after), [], "mantener todo no tiene cambios que guardar");
	assert.equal(withLifecycleDefaults(processConfig(repo), "main").lifecycle?.land.base, "main");
});

// Review #118: «Todo automático» guarda «repetir» sin tocar Intentos. Sin Intentos, repetir usa las rondas de después del PR
// (lo que el bloque muestra como «después»); el bloque y el resumen dicen lo mismo que hace el selector.
test("Todo automático sin Intentos configurado: los reintentos son el «después» del bloque, y el resumen lo dice", () => {
	const today = config(foundations(), lifecycle(withShip)), auto = applyPreset(today, "auto");
	assert.equal(auto.foundations.intentos, undefined, "el preset sigue sin tocar Intentos");
	assert.equal(operationRetries(readRules(auto), auto.lifecycle!.corrections.maxRounds), 2, "repite de verdad: 2 veces, las rondas de después");
	assert.equal(operationRetries(readRules(today), today.lifecycle!.corrections.maxRounds), 0, "un repo sin reglas nuevas sigue sin reintentos");
	assert.deepEqual(readAttempts(auto), { kind: "split", before: 3, after: 2, retries: 2 });
	assert.equal(attemptsLabel(readAttempts(auto)), "3 antes / 2 después");
	assert.ok(processChanges(today, auto).includes("Intentos: 3 antes / 2 después · sin reintentos de operaciones → 3 antes / 2 después"), "el resumen muestra que ahora repite");
	assert.deepEqual(readAttempts(applyPreset(auto, "ask")), readAttempts(today), "Todo con tu sí vuelve a lo de siempre, como un repo sin reglas");
	assert.equal(operationRetries(readRules(applyAttempts(auto, 5)), 2), 5, "con Intentos configurado manda ese número");
	assert.deepEqual(readAttempts(applyAttempts(auto, 5)), { kind: "single", value: 5 });
});

// Review #118: una sola función para «quién revisa»; la puerta del bloque Review y el resumen dicen lo mismo.
test("quién revisa: el mismo texto en la puerta del bloque Review y en el resumen", () => {
	const gha = config(foundations(), lifecycle((block) => { block.review.provider = { kind: "gha", workflow: ".github/workflows/claude-review.yml", ref: "main", contract: "omi-review-v1", model: "claude-opus-5-5", effort: "xhigh" }; }));
	const text = reviewerText(gha.lifecycle!.review.provider);
	assert.equal(text, "GitHub Actions · claude-review.yml@main · modelo: Opus 5.5 · esfuerzo: xhigh");
	assert.equal(describeProcess(gha).find((row) => row.id === "review.provider")?.value, text);
	assert.equal(reviewBlock.today({ config: gha } as Parameters<typeof reviewBlock.today>[0], {} as ProcessFacts), `${text} · espera 20 min`);
	assert.equal(reviewerText({ kind: "local" }), "Revisor local");
	assert.equal(reviewerText({ kind: "github", reviewers: ["ada", "bob"] }), "Personas en GitHub (ada, bob)");
});
