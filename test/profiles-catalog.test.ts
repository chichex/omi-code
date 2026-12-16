// El catálogo local de perfiles: el formato (versión 1, con lo que guardó el harness viejo) y el store en el agentDir.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultFlowConfig, OMI_LENSES } from "../src/flow/config.ts";
import { EXPLORER_ROW, isProfileModelId, parseProfileCatalog, PLAN_LENS_ROWS, PLAN_LENSES, PLAN_VERIFIER_ROW, PLANNER_ROW, PR_LENS_ROWS, PR_LENSES, PR_VERIFIER_ROW, profileCell, type ModelProfile } from "../src/profiles/catalog.ts";
import { modelProfileStore } from "../src/profiles/store.ts";

const fast = { provider: "fake-fast", id: "same/model" };
const deep = { provider: "fake-deep", id: "same/model" };
// `smoke` y `ship` son filas que OMI Flow todavía no usa: nada las migra. (`plan` y `verify` sí: pasan a `planner` y a las filas `plan · <lens>` de la Fase 5.)
const original: ModelProfile = { name: "Mi perfil", models: { smoke: fast, ship: deep } };
async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
	const root = await mkdtemp(join(tmpdir(), "omi-profiles-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

test("el formato sigue en versión 1: lee lo anterior y rechaza un effort o una clave que no conoce", () => {
	const legacy = { version: 1, defaultProfile: original.name, profiles: [original] };
	assert.deepEqual(parseProfileCatalog(legacy), legacy, "un catálogo sin orquestador ni effort se lee igual");
	const full: ModelProfile = { name: "Completo", orchestrator: { ...deep, thinking: "xhigh" }, models: { smoke: { ...fast, thinking: "off" } } };
	assert.deepEqual(parseProfileCatalog({ version: 1, defaultProfile: null, profiles: [full] }).profiles[0], full);
	assert.deepEqual(profileCell(full, "orchestrator"), full.orchestrator); assert.deepEqual(profileCell(full, "smoke"), full.models.smoke);
	const catalog = (profile: unknown) => ({ version: 1, defaultProfile: null, profiles: [profile] });
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", models: { smoke: { ...fast, thinking: "ultra" } } })), /inválido/);
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", orchestrator: { ...fast, effort: "high" }, models: {} })), /inválido/);
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", orchestrator: { provider: "p", id: "con​cero" }, models: {} })), /inválido/, "el id del orquestador también debe ser visible");
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", models: {}, base: fast })), /inválido/);
	assert.equal(isProfileModelId("openrouter", "anthropic/claude-x"), true);
	assert.equal(isProfileModelId("con espacio", "m"), false);
	assert.equal(isProfileModelId("p", "con​cero"), false);
});

test("Implementar del harness viejo pasa a Implementador al leer, sin pisar uno ya elegido", () => {
	const read = (models: ModelProfile["models"]) => parseProfileCatalog({ version: 1, defaultProfile: null, profiles: [{ name: "P", models }] }).profiles[0]!.models;
	assert.deepEqual(read({ implement: fast, ship: deep }), { implementer: fast, ship: deep });
	assert.deepEqual(read({ implement: fast, implementer: deep }), { implementer: deep }, "el Implementador elegido gana y la fila vieja se va");
});

test("Explorar del harness viejo pasa a la fila Exploración (de la Fase 4) al leer, sin pisar una ya elegida; Clasificar ya no existe y se borra", () => {
	const read = (models: ModelProfile["models"]) => parseProfileCatalog({ version: 1, defaultProfile: null, profiles: [{ name: "P", models }] }).profiles[0]!.models;
	assert.deepEqual([EXPLORER_ROW.key, EXPLORER_ROW.label], ["explorer", "Exploración"]);
	assert.deepEqual(read({ explore: fast, ship: deep }), { explorer: fast, ship: deep }, "Explorar alimenta a Exploración y se va");
	assert.deepEqual(read({ explore: fast, explorer: deep }), { explorer: deep }, "la Exploración elegida gana y la fila vieja se va");
	assert.deepEqual(read({ classify: fast, smoke: deep }), { smoke: deep }, "Clasificar la hace el Orquestador en el triage: se borra");
	assert.deepEqual(read({ classify: fast }), {}, "un perfil que sólo la tenía queda sin filas");
	const moved = read({ explore: fast });
	assert.deepEqual(read(moved), moved, "leerlo otra vez no cambia nada");
});

test("Review local del harness viejo pasa de una vez a todas las filas pr · <lente>, sin pisar las ya elegidas, y recién después se borra", () => {
	const read = (models: ModelProfile["models"]) => parseProfileCatalog({ version: 1, defaultProfile: null, profiles: [{ name: "P", models }] }).profiles[0]!.models;
	const lenses = PR_LENSES.map((lens) => `pr.${lens}`);
	assert.deepEqual(PR_LENS_ROWS.map((row) => row.key), lenses);
	assert.deepEqual([...PR_LENSES], [...defaultFlowConfig().steps.find((step) => step.id === "pr")!.lenses.map((lens) => lens.id), "completeness"], "son las filas del default más pr · completeness");
	assert.deepEqual(read({ reviewLocal: fast, smoke: deep }), { ...Object.fromEntries(lenses.map((row) => [row, fast])), smoke: deep }, "Review local alimenta a todas");
	assert.deepEqual(read({ reviewLocal: fast, "pr.completeness": deep }), Object.fromEntries(lenses.map((row) => [row, row === "pr.completeness" ? deep : fast])), "la fila ya elegida gana y Review local se va");
	assert.deepEqual(read({ "pr.security": deep }), { "pr.security": deep }, "sin Review local no se inventa nada");
	const moved = read({ reviewLocal: fast });
	assert.deepEqual(read(moved), moved, "leerlo otra vez no cambia nada");
	delete moved["pr.quality"];
	assert.equal(read(moved)["pr.quality"], undefined, "vaciar una fila no la vuelve a llenar: la vieja ya no está");
	// El verificador (#150) no es un lente: su fila nace vacía y Review local no la llena.
	assert.deepEqual([PR_VERIFIER_ROW.key, PR_VERIFIER_ROW.label], ["pr.verificador", "pr · verificador"]); assert.ok(!PR_LENS_ROWS.some((row) => row.key === PR_VERIFIER_ROW.key));
	assert.equal(read({ reviewLocal: fast })[PR_VERIFIER_ROW.key], undefined);
	assert.deepEqual(read({ [PR_VERIFIER_ROW.key]: deep }), { [PR_VERIFIER_ROW.key]: deep }, "la clave la acepta el formato");
});

test("Planificar del harness viejo pasa a Planificador y Verificar a todas las filas plan · <lente>, sin pisar las ya elegidas; plan · verificador nace vacía", () => {
	const read = (models: ModelProfile["models"]) => parseProfileCatalog({ version: 1, defaultProfile: null, profiles: [{ name: "P", models }] }).profiles[0]!.models;
	// Todos los lentes que acepta `.omi/flow.json` en `plan`, no sólo los del default: cada uno tiene su fila.
	const lenses = PLAN_LENSES.map((lens) => `plan.${lens}`);
	assert.deepEqual([...PLAN_LENSES], [...OMI_LENSES]); assert.deepEqual(PLAN_LENS_ROWS.map((row) => row.key), lenses); assert.deepEqual(PLAN_LENS_ROWS.map((row) => row.label), PLAN_LENSES.map((lens) => `plan · ${lens}`));
	assert.deepEqual([PLANNER_ROW.key, PLANNER_ROW.label], ["planner", "Planificador"]); assert.deepEqual([PLAN_VERIFIER_ROW.key, PLAN_VERIFIER_ROW.label], ["plan.verificador", "plan · verificador"]);
	assert.ok(!PLAN_LENS_ROWS.some((row) => row.key === PLAN_VERIFIER_ROW.key));
	assert.deepEqual(read({ plan: fast, verify: deep, ship: fast }), { planner: fast, ...Object.fromEntries(lenses.map((row) => [row, deep])), ship: fast }, "Planificar alimenta al Planificador y Verificar, a cada plan · <lente>");
	assert.deepEqual(read({ plan: fast, planner: deep, verify: deep, "plan.security": fast }), { planner: deep, ...Object.fromEntries(lenses.map((row) => [row, row === "plan.security" ? fast : deep])) }, "lo ya elegido gana y las viejas se van");
	assert.equal(read({ verify: deep })[PLAN_VERIFIER_ROW.key], undefined, "Verificar no alimenta al verificador: no es un lente");
	assert.deepEqual(read({ [PLAN_VERIFIER_ROW.key]: deep }), { [PLAN_VERIFIER_ROW.key]: deep }, "la clave la acepta el formato");
	assert.deepEqual(read({ ship: deep }), { ship: deep }, "sin las viejas no se inventa nada");
	const moved = read({ plan: fast, verify: deep });
	assert.deepEqual(read(moved), moved, "leerlo otra vez no cambia nada");
	delete moved["plan.quality"];
	assert.equal(read(moved)["plan.quality"], undefined, "vaciar una fila no la vuelve a llenar: la vieja ya no está");
});

test("un perfil válido con muchas filas sigue siendo válido después de migrar: Verificar y Review local se copian a varias filas y el resultado se puede guardar y volver a leer", () => {
	// 60 filas propias más `verify` y `reviewLocal`: antes de migrar son 62 (válido); migradas, 60 + 7 + 6 = 73, que se escriben y se leen de nuevo.
	const own = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`extra_${index}`, fast]));
	const parse = (models: ModelProfile["models"]) => parseProfileCatalog({ version: 1, defaultProfile: null, profiles: [{ name: "P", models }] });
	const migrated = parse({ ...own, verify: deep, reviewLocal: fast });
	assert.equal(Object.keys(migrated.profiles[0]!.models).length, 73);
	assert.deepEqual(parseProfileCatalog(JSON.parse(JSON.stringify(migrated))), migrated, "lo que se escribió migrado se vuelve a leer");
});

test("un perfil válido de 128 filas con Verificar y Review local sigue siendo válido después de migrar (139 filas), se guarda y se vuelve a leer; el legado pasa de 128 y lo migrado de 139, no", async t => {
	const own = Object.fromEntries(Array.from({ length: 126 }, (_, index) => [`extra_${index}`, fast]));
	const catalog = (models: ModelProfile["models"]) => ({ version: 1, defaultProfile: null, profiles: [{ name: "P", models }] });
	// 126 propias más `verify` y `reviewLocal` son 128 (válido): migradas, 126 + 7 + 6 = 139.
	const migrated = parseProfileCatalog(catalog({ ...own, verify: deep, reviewLocal: fast }));
	const rows = migrated.profiles[0]!.models;
	assert.equal(Object.keys(rows).length, 139);
	assert.deepEqual(PLAN_LENS_ROWS.map((row) => rows[row.key]), PLAN_LENS_ROWS.map(() => deep)); assert.deepEqual(PR_LENS_ROWS.map((row) => rows[row.key]), PR_LENS_ROWS.map(() => fast));
	assert.ok(rows.verify === undefined && rows.reviewLocal === undefined, "las viejas se fueron");
	// Lo que guarda `saveCatalog` se vuelve a leer: sin migrar de nuevo ni perder celdas.
	const store = modelProfileStore(await fixture(t));
	await store.saveCatalog(catalog({ ...own, verify: deep, reviewLocal: fast }));
	const read = await store.readCatalog();
	assert.deepEqual(read, migrated); assert.deepEqual(parseProfileCatalog(read), migrated, "y otra lectura tampoco cambia nada");
	// Lo ya elegido gana sobre lo que copia la fila vieja.
	const kept = parseProfileCatalog(catalog({ verify: deep, "plan.security": fast })).profiles[0]!.models;
	assert.deepEqual([kept["plan.security"], kept["plan.quality"], kept.verify], [fast, deep, undefined]);
	// El formato anterior pasa de 128 filas: se rechaza (con las filas viejas, antes de migrar). Ya migrado, el tope es el de lo que puede salir de 128 (139).
	assert.throws(() => parseProfileCatalog(catalog({ ...own, extra_126: fast, verify: deep, reviewLocal: fast })), /Catálogo de perfiles inválido/, "129 filas con filas viejas");
	const normalized = (count: number) => catalog(Object.fromEntries(Array.from({ length: count }, (_, index) => [`extra_${index}`, fast])));
	assert.equal(Object.keys(parseProfileCatalog(normalized(139)).profiles[0]!.models).length, 139);
	assert.throws(() => parseProfileCatalog(normalized(140)), /Catálogo de perfiles inválido/, "140 filas ya migradas");
});

test("persiste el catálogo con permisos privados, en el directorio de siempre", async t => {
	const agent = await fixture(t);
	const store = modelProfileStore(agent);
	assert.deepEqual(await store.readCatalog(), { version: 1, defaultProfile: null, profiles: [] });
	const catalog = { version: 1 as const, defaultProfile: original.name, profiles: [original, { name: "Revisor", models: { ship: deep } }] };
	await store.saveCatalog(catalog);
	assert.deepEqual(await modelProfileStore(agent).readCatalog(), catalog);
	const file = join(agent, "development-model-profiles", "catalog.json");
	assert.equal((await stat(file)).mode & 0o777, 0o600);
	assert.equal((await stat(join(agent, "development-model-profiles"))).mode & 0o777, 0o700);
});

test("rechaza catálogo inválido y no lee una ruta enlazada al proyecto", async t => {
	const root = await fixture(t);
	const agent = join(root, "agent");
	const repo = join(root, "repo");
	await mkdir(repo);
	const store = modelProfileStore(agent);
	for (const invalid of [
		{ defaultProfile: "inexistente", profiles: [] },
		{ defaultProfile: null, profiles: [original, original] },
		{ defaultProfile: null, profiles: [{ ...original, models: { ship: { ...deep, token: "not-a-field" } } }] },
		{ defaultProfile: null, profiles: [{ ...original, models: { githubActions: deep } }] },
	]) {
		await assert.rejects(store.saveCatalog({ version: 1, ...invalid }), /Catálogo de perfiles inválido/);
	}
	await store.saveCatalog({ version: 1, defaultProfile: null, profiles: [] });
	const file = join(agent, "development-model-profiles", "catalog.json");
	await writeFile(file, "{");
	await assert.rejects(store.readCatalog(), /Catálogo de perfiles inválido/);
	const repoFile = join(repo, "catalog.json");
	await writeFile(repoFile, JSON.stringify({ version: 1, defaultProfile: original.name, profiles: [original] }));
	await rm(file);
	await symlink(repoFile, file);
	await assert.rejects(store.readCatalog(), /enlace simbólico/);
	await store.saveCatalog({ version: 1, defaultProfile: null, profiles: [] });
	assert.equal(JSON.parse(await readFile(repoFile, "utf8")).defaultProfile, original.name);
});
