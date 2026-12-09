// El catálogo local de perfiles: el formato (versión 1, con lo que guardó el harness viejo) y el store en el agentDir.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isProfileModelId, parseProfileCatalog, profileCell, type ModelProfile } from "../src/profiles/catalog.ts";
import { modelProfileStore } from "../src/profiles/store.ts";

const fast = { provider: "fake-fast", id: "same/model" };
const deep = { provider: "fake-deep", id: "same/model" };
const original: ModelProfile = { name: "Mi perfil", models: { classify: fast, verify: deep } };
async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
	const root = await mkdtemp(join(tmpdir(), "omi-profiles-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

test("el formato sigue en versión 1: lee lo anterior y rechaza un effort o una clave que no conoce", () => {
	const legacy = { version: 1, defaultProfile: original.name, profiles: [original] };
	assert.deepEqual(parseProfileCatalog(legacy), legacy, "un catálogo sin orquestador ni effort se lee igual");
	const full: ModelProfile = { name: "Completo", orchestrator: { ...deep, thinking: "xhigh" }, models: { classify: { ...fast, thinking: "off" } } };
	assert.deepEqual(parseProfileCatalog({ version: 1, defaultProfile: null, profiles: [full] }).profiles[0], full);
	assert.deepEqual(profileCell(full, "orchestrator"), full.orchestrator); assert.deepEqual(profileCell(full, "classify"), full.models.classify);
	const catalog = (profile: unknown) => ({ version: 1, defaultProfile: null, profiles: [profile] });
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", models: { classify: { ...fast, thinking: "ultra" } } })), /inválido/);
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", orchestrator: { ...fast, effort: "high" }, models: {} })), /inválido/);
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", orchestrator: { provider: "p", id: "con​cero" }, models: {} })), /inválido/, "el id del orquestador también debe ser visible");
	assert.throws(() => parseProfileCatalog(catalog({ name: "X", models: {}, base: fast })), /inválido/);
	assert.equal(isProfileModelId("openrouter", "anthropic/claude-x"), true);
	assert.equal(isProfileModelId("con espacio", "m"), false);
	assert.equal(isProfileModelId("p", "con​cero"), false);
});

test("Implementar del harness viejo pasa a Implementador al leer, sin pisar uno ya elegido", () => {
	const read = (models: ModelProfile["models"]) => parseProfileCatalog({ version: 1, defaultProfile: null, profiles: [{ name: "P", models }] }).profiles[0]!.models;
	assert.deepEqual(read({ implement: fast, verify: deep }), { implementer: fast, verify: deep });
	assert.deepEqual(read({ implement: fast, implementer: deep }), { implementer: deep }, "el Implementador elegido gana y la fila vieja se va");
});

test("persiste el catálogo con permisos privados, en el directorio de siempre", async t => {
	const agent = await fixture(t);
	const store = modelProfileStore(agent);
	assert.deepEqual(await store.readCatalog(), { version: 1, defaultProfile: null, profiles: [] });
	const catalog = { version: 1 as const, defaultProfile: original.name, profiles: [original, { name: "Revisor", models: { reviewLocal: deep } }] };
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
