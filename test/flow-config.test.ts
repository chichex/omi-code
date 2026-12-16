import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_FLOW_FILE, FlowConfigError, defaultFlowConfig, parseFlowConfig, pathKind } from "../src/flow/config.ts";

// #133: el schema de .omi/flow.json. Todo lo ajustable va en settings; afuera, id, path y lenses.
const steps = (...extra: unknown[]) => [{ id: "disambiguation" }, { id: "implementation" }, { id: "pr" }, ...extra];
const problems = (raw: unknown): readonly string[] => {
	try { parseFlowConfig(raw); } catch (error) { if (error instanceof FlowConfigError) return error.problems; throw error; }
	assert.fail("tenía que ser inválido");
};

test("flow_config: el default pide confirmación en todo y completa las perillas", () => {
	const config = defaultFlowConfig();
	assert.deepEqual(config.steps.map((s) => s.id), ["disambiguation", "triage", "plan", "implementation", "pr", "merge", "ship"]);
	assert.deepEqual(config.confidence, { what: 80, how: 80 });
	assert.deepEqual(config.steps[0]!.settings, {}, "disambiguation no tiene perillas");
	assert.deepEqual(config.steps[3]!.settings, { auto: false, setup: [], gates: [], max_attempts: 3 });
	assert.deepEqual(config.steps[4]!.lenses.map((l) => l.id), ["consistency", "quality", "breaking_changes", "best_practices", "security"], "completeness de pr se activa por repo, no en el default");
	assert.equal(config.steps[5]!.settings.method, "squash");
	assert.ok(config.steps.every((s) => s.id === "disambiguation" || s.settings.auto === false));
});

test("flow_config: el ejemplo con cambios de la spec es válido; lo que falta toma el default", () => {
	const config = parseFlowConfig({ version: 1, settings: { confidence: { what: 90, how: 60 } }, steps: [
		{ id: "disambiguation" }, { id: "triage", settings: { auto: true } },
		{ id: "plan", settings: { auto: true, auto_review: true, auto_fix: true, max_rounds: 2 }, lenses: [{ id: "refuter" }, { id: "security" }] },
		{ id: "implementation", settings: { auto: true, setup: ["npm ci"], gates: ["npm test", "npm run typecheck"] } },
		{ id: "smoke", settings: { auto: false }, path: "scripts/omi/step_smoke.sh" },
		{ id: "pr", settings: { auto: true, max_rounds: 3 }, lenses: [{ id: "consistency" }, { id: "accessibility", path: ".omi/lenses/pr/accessibility.md" }, { id: "perf", path: ".github/workflows/omi_lens_pr_perf.yml" }] },
		{ id: "merge", settings: { auto: false, method: "rebase" } }, { id: "ship" },
	] });
	assert.deepEqual(config.confidence, { what: 90, how: 60 });
	const implementation = config.steps.find((s) => s.id === "implementation")!;
	assert.deepEqual(implementation.settings, { auto: true, setup: ["npm ci"], gates: ["npm test", "npm run typecheck"], max_attempts: 3 });
	assert.equal(config.steps.find((s) => s.id === "smoke")!.kind, "sh");
	const pr = config.steps.find((s) => s.id === "pr")!;
	assert.deepEqual(pr.settings, { auto: true, auto_review: false, auto_fix: false, max_rounds: 3 }, "un booleano que falta vale false");
	assert.deepEqual(pr.lenses.map((l) => l.kind), ["omi", "md", "workflow"]);
	assert.equal(config.steps.find((s) => s.id === "ship")!.settings.auto, false);
	assert.equal(config.steps.find((s) => s.id === "merge")!.settings.method, "rebase");
});

test("flow_config: las reglas que hacen inválido el archivo", () => {
	const cases: [unknown, RegExp][] = [
		[{ version: 1, steps: steps({ id: "seguridad" }) }, /«seguridad» no es un step de OMI y no tiene path/],
		[{ version: 1, steps: [{ id: "disambiguation", settings: { auto: true } }, { id: "implementation" }, { id: "pr" }] }, /disambiguation\): settings.auto no va en este step/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation" }, { id: "pr", settings: { gates: ["x"] } }] }, /pr\): settings.gates no va en este step/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation", settings: { auto_fix: true } }, { id: "pr" }] }, /implementation\): settings.auto_fix no va en este step/],
		[{ version: 1, steps: steps({ id: "merge", lenses: [{ id: "security" }] }) }, /merge\): este step no tiene un agente que corrija/],
		[{ version: 1, steps: steps({ id: "smoke", path: "scripts/smoke.sh", lenses: [{ id: "security" }] }) }, /smoke\): este step no tiene un agente que corrija/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation", lenses: [{ id: "perf", path: ".github/workflows/perf.yml" }] }, { id: "pr" }] }, /el lente perf es un workflow/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "pr" }] }, /falta el step implementation/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "pr" }, { id: "implementation" }] }, /implementation va antes de pr/],
		[{ version: 1, steps: steps({ id: "ship" }) }, /ship exige merge/],
		[{ version: 1, steps: steps({ id: "ship" }, { id: "merge" }) }, /merge va antes de ship/],
		[{ version: 1, steps: [{ id: "implementation" }, { id: "disambiguation" }, { id: "pr" }] }, /disambiguation va primero/],
		[{ version: 1, steps: steps({ id: "smoke", path: "scripts/smoke.py" }) }, /que termine en .sh o .md/],
		[{ version: 1, steps: steps({ id: "smoke", settings: { auto: true }, auto: true, path: "a.sh" }) }, /auto va dentro de settings/],
		[{ version: 1, steps: steps(), auto: true }, /auto no va arriba/],
		[{ version: 1, steps: steps({ id: "Smoke", path: "a.sh" }) }, /lower_snake_case/],
		[{ version: 1, steps: steps({ id: "pr" }) }, /«pr» está repetido/],
		[{ version: 1, steps: steps({ id: "security_scan", path: "a.sh" }, { id: "triage", path: "b.sh" }) }, /«triage» es un step de OMI/],
		[{ version: 2, steps: steps() }, /version tiene que ser 1/],
		[{ version: 1, settings: { confidence: { what: 101 } }, steps: steps() }, /confidence.what tiene que ser un entero de 0 a 100/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation", settings: { max_attempts: 0 } }, { id: "pr" }] }, /max_attempts tiene que ser un entero de 1 a 10/],
		[{ version: 1, steps: steps({ id: "merge", settings: { method: "fast-forward" } }) }, /method tiene que ser squash, merge o rebase/],
		[{ version: 1, steps: steps({ id: "merge", settings: { method: null } }) }, /method tiene que ser squash, merge o rebase/],
		[{ version: 1, settings: { confidence: null }, steps: steps() }, /confidence tiene que ser un objeto/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation", settings: { auto: null } }, { id: "pr" }] }, /auto tiene que ser true o false/],
		[{ version: 1, steps: [{ id: "implementation" }, { id: "pr" }] }, /falta el step disambiguation/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation" }] }, /falta el step pr/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation" }, { id: "merge" }, { id: "pr" }] }, /pr va antes de merge/],
		[{ version: 1, steps: [{ id: "disambiguation", lenses: [{ id: "security" }] }, { id: "implementation" }, { id: "pr" }] }, /disambiguation\): este step no tiene un agente que corrija/],
		[{ version: 1, steps: [{ id: "disambiguation" }, { id: "triage", lenses: [{ id: "security" }] }, { id: "implementation" }, { id: "pr" }] }, /triage\): este step no tiene un agente que corrija/],
		[{ version: 1, steps: steps({ id: "merge" }, { id: "ship", lenses: [{ id: "security" }] }) }, /ship\): este step no tiene un agente que corrija/],
		[{ version: 1, steps: steps({ id: "smoke", path: "/abs/smoke.sh" }) }, /ruta relativa del repo, sin \.\. ni \//],
	];
	for (const [raw, expected] of cases) assert.ok(problems(raw).some((p) => expected.test(p)), `${JSON.stringify(raw)}\n${problems(raw).join("\n")}`);
});

test("flow_config: un step .md propio lleva lentes y perillas de lentes; un número que falta usa el default", () => {
	const config = parseFlowConfig({ version: 1, steps: [{ id: "disambiguation" }, { id: "plan", lenses: [{ id: "security" }] }, { id: "implementation" },
		{ id: "docs_review", path: ".omi/steps/docs.md", settings: { auto: true, auto_fix: true }, lenses: [{ id: "consistency" }] }, { id: "pr" }] });
	const docs = config.steps.find((s) => s.id === "docs_review")!;
	assert.equal(docs.kind, "md"); assert.deepEqual(docs.settings, { auto: true, auto_review: false, auto_fix: true, max_rounds: 2 });
	assert.deepEqual(config.steps.find((s) => s.id === "plan")!.lenses.map((l) => l.id), ["security"], "la lista de lentes de plan reemplaza a la del default");
});

test("flow_config: las listas reemplazan y el mínimo válido es disambiguation, implementation y pr", () => {
	const config = parseFlowConfig({ version: 1, steps: steps() });
	assert.deepEqual(config.steps.map((s) => s.id), ["disambiguation", "implementation", "pr"]);
	assert.deepEqual(config.steps[2]!.lenses, [], "un step sin lenses no tiene lentes");
	assert.deepEqual(config.steps[2]!.settings, { auto: false });
	assert.ok(DEFAULT_FLOW_FILE.steps.length > config.steps.length);
});

test("flow_config: la ruta dice qué es", () => {
	assert.equal(pathKind("scripts/omi/step_smoke.sh"), "sh");
	assert.equal(pathKind(".omi/lenses/pr/accessibility.md"), "md");
	assert.equal(pathKind(".github/workflows/omi_lens_pr_perf.yml"), "workflow");
	for (const bad of ["scripts/smoke.py", "/abs/a.sh", "../a.sh", "a/../b.sh", ".github/workflows/sub/x.yml", ""]) assert.equal(pathKind(bad), undefined, bad);
});
