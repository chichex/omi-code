import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PHASES } from "../src/harness/phases.ts";
import { profileStage, resolveProfileModel, workStage, type ModelProfile } from "../src/harness/model-profiles.ts";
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
	assert.equal(resolveProfileModel(registry, base, original, "verify"), selected);
	assert.equal(resolveProfileModel(registry, base, original, "reviewLocal"), base);
	assert.equal(resolveProfileModel(registry, base, undefined, "verify"), base);
	authed = false;
	assert.throws(() => resolveProfileModel(registry, base, original, "verify"), /Verificar.*fake-deep\/same\/model.*autenticación/);
	assert.throws(() => resolveProfileModel({ ...registry, find: () => base }, base, original, "verify"), /Verificar.*fake-deep\/same\/model.*no está disponible/);
	assert.throws(() => resolveProfileModel({ ...registry, find: () => ({ ...selected, api: "pi-virtual" }) }, base, original, "verify"), /no está disponible/);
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
