import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PHASES } from "../src/harness/phases.ts";
import { isProfileModelId, parseProfileCatalog, parseProfileSelection, profileCell, profileStage, PROFILE_ROWS, resolveProfileTarget, workStage, type ModelProfile } from "../src/harness/model-profiles.ts";
import { modelProfileStore } from "../src/tui/development-profile-store.ts";

const fast = { provider: "fake-fast", id: "same/model" };
const deep = { provider: "fake-deep", id: "same/model" };
const original: ModelProfile = { name: "Mi perfil", models: { classify: fast, verify: deep } };
const identity = { commonDir: "/repos/first/.git", issue: 107, url: "https://github.com/example/first/issues/107" };
async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
	const root = await mkdtemp(join(tmpdir(), "omi-dev-profiles-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

test("proyecta todas las fases; Verificar no es Review local", () => {
	assert.deepEqual(PHASES.map(({ id }) => [id, profileStage(id)]), [
		["explore", "explore"], ["decide", "explore"], ["recipe", "plan"], ["diagnose", "plan"],
		["spec", "plan"], ["approve", "plan"], ["implement", "implement"], ["verify", "verify"], ["pr", undefined],
		["review", undefined], ["land", undefined], ["ship", undefined], ["delivered", undefined], ["done", undefined], ["closed", undefined],
	]);
});

test("una ronda de corrección post-PR en curso usa Implementar", () => {
	const at = (phase: string, status?: string) => ({ phase, version: 2, lifecycle: { status: "enabled", corrections: status ? [{ status }] : [] } }) as never;
	assert.equal(workStage(at("pr", "coding")), "implement");
	assert.equal(workStage(at("review", "coding")), "implement");
	assert.equal(workStage(at("pr", "verified")), undefined);
	assert.equal(workStage(at("pr", "pushed")), undefined);
	assert.equal(workStage(at("pr")), undefined);
	assert.equal(workStage(at("verify")), "verify");
});

test("una corrección post-PR respeta la fase: verify usa Verificar; pr con ronda o fix-forward en coding usa Implementar", () => {
	const round = (phase: string, status: string) => ({ phase, version: 2, lifecycle: { status: "enabled", corrections: [{ status }] }, steps: [] }) as never;
	assert.equal(workStage(round("verify", "coding")), "verify");
	assert.equal(workStage(round("implement", "coding")), "implement");
	assert.equal(workStage(round("pr", "coding")), "implement");
	const forward = { phase: "pr", version: 2, lifecycle: { status: "enabled", corrections: [], activeRecoveryId: "w", recoveryWorkspaces: [{ id: "w", status: "coding" }] } } as never;
	assert.equal(workStage(forward), "implement");
});

test("resuelve identidad exacta y distingue ausencia, catálogo y autenticación", () => {
	const base = { ...fast, contextWindow: 50 };
	const selected = { ...deep, contextWindow: 100 };
	let authed = true;
	const registry = {
		find: (provider: string, id: string) => [base, selected].find(m => m.provider === provider && m.id === id),
		hasConfiguredAuth: () => authed,
	};
	assert.equal(resolveProfileTarget(registry, original, "verify")?.model, selected);
	assert.equal(resolveProfileTarget(registry, original, "reviewLocal"), undefined, "sin celda ni orquestador el perfil no decide: quien llama usa su base");
	assert.equal(resolveProfileTarget(registry, undefined, "verify"), undefined, "sin perfil tampoco");
	authed = false;
	assert.throws(() => resolveProfileTarget(registry, original, "verify"), /Verificar.*fake-deep\/same\/model.*autenticación/);
	assert.throws(() => resolveProfileTarget({ ...registry, find: () => base }, original, "verify"), /Verificar.*fake-deep\/same\/model.*no está disponible/);
	assert.throws(() => resolveProfileTarget({ ...registry, find: () => ({ ...selected, api: "pi-virtual" }) }, original, "verify"), /no está disponible/);
});

test("la celda de la etapa manda; vacía hereda modelo y effort del orquestador", () => {
	const orchestrator = { provider: "fake-orch", id: "o" };
	const models = [fast, deep, orchestrator].map(m => ({ ...m, contextWindow: 100 }));
	const registry = { find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id), hasConfiguredAuth: () => true };
	const [fastModel, deepModel, orchModel] = models;
	const profile: ModelProfile = { name: "Tabla", orchestrator: { ...orchestrator, thinking: "medium" }, models: { classify: { ...fast, thinking: "low" }, verify: deep } };
	assert.deepEqual(resolveProfileTarget(registry, profile, "classify"), { model: fastModel, thinking: "low", source: "stage" });
	assert.deepEqual(resolveProfileTarget(registry, profile, "verify"), { model: deepModel, thinking: "medium", source: "stage" }, "una celda sin effort toma el del orquestador");
	assert.deepEqual(resolveProfileTarget(registry, profile, "plan"), { model: orchModel, thinking: "medium", source: "orchestrator" });
	assert.deepEqual(resolveProfileTarget(registry, profile, undefined), { model: orchModel, thinking: "medium", source: "orchestrator" }, "pr, review, land y ship no tienen etapa: usan el orquestador");
	assert.equal(resolveProfileTarget(registry, profile, "reviewLocal")?.model, orchModel, "con orquestador, el base del chat ya no se usa");
	assert.equal(resolveProfileTarget(registry, original, "plan"), undefined, "sin orquestador ni celda, el perfil no decide");
	assert.equal(resolveProfileTarget(registry, original, undefined), undefined);
	assert.throws(() => resolveProfileTarget({ ...registry, find: () => undefined }, profile, "plan"), /Orquestador · fake-orch\/o.*no está disponible/);
	assert.throws(() => resolveProfileTarget({ ...registry, hasConfiguredAuth: () => false }, profile, undefined), /Orquestador · fake-orch\/o.*autenticación/);
	assert.deepEqual(PROFILE_ROWS, ["orchestrator", "classify", "explore", "plan", "implement", "verify", "reviewLocal"]);
	assert.deepEqual(PROFILE_ROWS.map(row => profileCell(profile, row)?.provider), ["fake-orch", "fake-fast", undefined, undefined, undefined, "fake-deep", undefined]);
});

test("el formato sigue en versión 1: lee lo anterior y rechaza un effort o una clave que no conoce", () => {
	const legacy = { version: 1, defaultProfile: original.name, profiles: [original] };
	assert.deepEqual(parseProfileCatalog(legacy), legacy, "un catálogo sin orquestador ni effort se lee igual");
	assert.deepEqual(parseProfileSelection(original), original);
	const full: ModelProfile = { name: "Completo", orchestrator: { ...deep, thinking: "xhigh" }, models: { classify: { ...fast, thinking: "off" } } };
	assert.deepEqual(parseProfileSelection(full), full);
	const catalog = (profile: unknown) => ({ version: 1, defaultProfile: null, profiles: [profile] });
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", models: { classify: { ...fast, thinking: "ultra" } } })), /inválido/);
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", orchestrator: { ...fast, effort: "high" }, models: {} })), /inválido/);
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", orchestrator: { provider: "p", id: "con\u200bcero" }, models: {} })), /inválido/, "el id del orquestador también debe ser visible");
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", models: {}, base: fast })), /inválido/);
	assert.equal(isProfileModelId("openrouter", "anthropic/claude-x"), true);
	assert.equal(isProfileModelId("con espacio", "m"), false);
	assert.equal(isProfileModelId("p", "con\u200bcero"), false);
});

test("persiste el catálogo y las capturas independientes con permisos privados", async t => {
	const agent = await fixture(t);
	const store = modelProfileStore(agent);
	assert.deepEqual(await store.readCatalog(), { version: 1, defaultProfile: null, profiles: [] });
	assert.equal(await store.readSelection(identity), undefined);
	const catalog = { version: 1 as const, defaultProfile: original.name, profiles: [original, { name: "Revisor", models: { reviewLocal: deep } }] };
	await store.saveCatalog(catalog);
	assert.deepEqual(await modelProfileStore(agent).readCatalog(), catalog);
	const file = join(agent, "development-model-profiles", "catalog.json");
	assert.equal((await stat(file)).mode & 0o777, 0o600);
	assert.equal((await stat(join(agent, "development-model-profiles"))).mode & 0o777, 0o700);
	assert.deepEqual(await store.pinSelection(identity, original), original);
	await store.saveCatalog({ version: 1, defaultProfile: null, profiles: [] });
	const reopened = modelProfileStore(agent);
	assert.deepEqual(await reopened.pinSelection(identity, null), original);
	assert.deepEqual(await reopened.readSelection(identity), original);
	assert.equal(await reopened.readSelection({ ...identity, commonDir: "/repos/second/.git" }), undefined);
	const separate = { ...identity, issue: 108, url: "https://github.com/example/first/issues/108" };
	assert.equal(await reopened.pinSelection(separate, null), null);
	assert.equal(await reopened.pinSelection(separate, original), null);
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
		{ defaultProfile: null, profiles: [{ ...original, models: { verify: { ...deep, token: "not-a-field" } } }] },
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
