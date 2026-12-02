import assert from "node:assert/strict";
import test from "node:test";
import { readGit } from "../src/tui/workspace/data.ts";
import { requestDevelopmentBegin } from "../src/tui/development-tickets.ts";
import { agentDir } from "../src/core/paths.ts";
import { modelProfileStore } from "../src/tui/development-profile-store.ts";
import type { ModelProfile } from "../src/harness/model-profiles.ts";
import { beginFixture } from "./helpers/development-begin.ts";

const fast = { provider: "fast", id: "same", name: "Falso rápido" };
const careful = { provider: "careful", id: "same", name: "Falso cuidadoso" };
const normal = { name: "Normal", models: { classify: { provider: fast.provider, id: fast.id } } };
const another = { name: "Otro", models: { classify: { provider: careful.provider, id: careful.id } } };
const request = { title: "Cambiar resultado", body: "Actualizar el resultado esperado.", reason: "Pedido nuevo" };
type Fixture = Awaited<ReturnType<typeof beginFixture>>;
const identity = async (f: Fixture, issue: number) => ({ commonDir: (await readGit(f.root))!.commonDir, issue, url: `https://github.com/test/repo/issues/${issue}` });
async function catalog(f: Fixture, profiles: ModelProfile[] = [normal, another], defaultProfile: string | null = normal.name) {
	await modelProfileStore(agentDir(f.home)).saveCatalog({ version: 1, defaultProfile, profiles });
}
async function panel(f: Fixture, issue: number) {
	const current = f.current();
	requestDevelopmentBegin({ sendUserMessage: text => {
		if (typeof text !== "string") throw new Error("Se esperaba el comando interno de arranque");
		current.send(text, { expandPromptTemplates: true });
	} }, current.manager.getSessionFile()!, { issue });
	await f.flush();
}

test("el pedido nuevo usa el predeterminado sin pregunta y conserva el modelo base de la sesión", async t => {
	const f = await beginFixture(t, { profileModels: [fast, careful] });
	await catalog(f);
	await f.ask(request);
	assert.deepEqual(f.classifiers, [fast]);
	assert.deepEqual(f.prompts, []);
	assert.match(f.remote.loaderTitles[0]!, /Normal.*fast\/same|fast\/same.*Normal/);
	assert.equal(f.current().manager.getBranch().findLast(e => e.type === "model_change")?.provider, "mock");
	assert.deepEqual(await modelProfileStore(agentDir(f.home)).readSelection(await identity(f, 43)), normal);
});

test("el panel aplica una elección de un solo uso; retomar no consume otra elección ni aplica ediciones", async t => {
	const f = await beginFixture(t, { profileModels: [fast, careful] });
	await catalog(f);
	f.chooseProfile(another.name);
	await panel(f, 42);
	assert.deepEqual(f.classifiers, [careful]);
	await f.reload();
	await f.openMain();
	await catalog(f, [normal]);
	f.chooseProfile(normal.name);
	await panel(f, 42);
	assert.deepEqual(f.classifiers, [careful], "el issue guardado no se reclasifica");
	assert.deepEqual(await modelProfileStore(agentDir(f.home)).readSelection(await identity(f, 42)), another);
	await f.openMain();
	await catalog(f, [normal, another], another.name);
	await f.ask(request);
	assert.deepEqual(f.classifiers, [careful, fast], "retomar no consumió el próximo perfil");
	await f.openMain();
	f.chooseProfile(normal.name);
	f.chooseProfile(undefined);
	await f.ask(request);
	assert.deepEqual(f.classifiers, [careful, fast, careful], "cancelar vuelve al predeterminado");
});

test("una clasificación que vuelve al chat no cambia el modelo ni gasta la elección", async t => {
	const f = await beginFixture(t, { profileModels: [fast, careful] });
	await catalog(f);
	const original = f.current();
	const requestClassify = f.remote.requestClassify;
	const evaluation = JSON.parse(requestClassify);
	f.remote.requestClassify = JSON.stringify({ ...evaluation, assessment: { ...evaluation.assessment, scope: "localized", impact: "documentation" } });
	f.chooseProfile(another.name);
	await f.ask(request);
	assert.equal(f.current(), original);
	assert.equal(f.current().ctx.model?.provider, "mock");
	assert.deepEqual(f.remote.created, []);
	f.remote.requestClassify = requestClassify;
	await f.ask(request);
	assert.deepEqual(f.classifiers, [careful, careful]);
	assert.deepEqual(await modelProfileStore(agentDir(f.home)).readSelection(await identity(f, 43)), another);
});

test("un arranque interrumpido conserva la selección sin reclasificar al recuperar la sesión preparada", async t => {
	const f = await beginFixture(t, { profileModels: [fast, careful] });
	await catalog(f);
	f.remote.cancelSwitch = true;
	await panel(f, 42);
	assert.equal(f.current().ctx.cwd, f.root);
	await catalog(f, [another], another.name);
	f.remote.cancelSwitch = false;
	await f.reload();
	await panel(f, 42);
	assert.deepEqual(f.classifiers, [fast]);
	assert.notEqual(f.current().ctx.cwd, f.root);
	assert.deepEqual(await modelProfileStore(agentDir(f.home)).readSelection(await identity(f, 42)), normal);
});

test("retomar por chat no valida la elección pendiente aunque el modelo base no tenga auth", async t => {
	const f = await beginFixture(t, { profileModels: [fast], unauthenticatedProvider: "mock" });
	await catalog(f);
	await panel(f, 42);
	assert.notEqual(f.current().ctx.cwd, f.root);
	await f.openMain();
	await catalog(f, [another], another.name);
	await f.ask({ issue: 42, reason: "Retomar el trabajo" });
	assert.notEqual(f.current().ctx.cwd, f.root);
	assert.deepEqual(f.classifiers, [fast]);
	assert.deepEqual(await modelProfileStore(agentDir(f.home)).readSelection(await identity(f, 42)), normal);
});

test("retomar un issue con perfil fijado y arranque cortado valida el perfil fijado, no el del próximo trabajo", async t => {
	const f = await beginFixture(t, { profileModels: [fast], unauthenticatedProvider: "mock" });
	await catalog(f, [], null);
	await modelProfileStore(agentDir(f.home)).pinSelection(await identity(f, 42), normal);
	await f.ask({ issue: 42, reason: "Retomar el trabajo" });
	assert.deepEqual(f.classifiers, [fast]);
});

test("Clasificar usa el orquestador si su celda está vacía, y razona sólo con effort explícito", async t => {
	const thinker = { provider: "thinker", id: "same", name: "Falso que razona", reasoning: true, maxTokens: 12_000 };
	const f = await beginFixture(t, { profileModels: [fast, thinker] });
	const orchestrated = { name: "Orquestado", orchestrator: { provider: thinker.provider, id: thinker.id, thinking: "high" as const }, models: {} };
	await catalog(f, [normal, orchestrated], orchestrated.name);
	await f.ask(request);
	assert.deepEqual(f.classifiers, [thinker], "sin celda Clasificar, clasifica el orquestador y no el modelo del chat");
	assert.deepEqual(f.classifyEfforts, ["high:12000"], "con effort, pensar y responder comparten un tope mayor, acotado al del modelo");
	assert.match(f.remote.loaderTitles[0]!, /Orquestado.*thinker\/same/);
	await f.openMain();
	await catalog(f);
	await f.ask(request);
	assert.deepEqual(f.classifyEfforts, ["high:12000", "-"], "sin effort en el perfil, la clasificación corre sin razonamiento como siempre");
});

for (const problem of ["missing", "auth"] as const) test(`una asignación explícita ${problem} no envía a otro proveedor ni crea recursos`, async t => {
	const f = await beginFixture(t, { profileModels: problem === "auth" ? [fast] : [], unauthenticatedProvider: "fast" });
	await catalog(f);
	await f.ask(request);
	assert.deepEqual(f.classifiers, []);
	assert.deepEqual(f.remote.created, []);
	assert.match(f.current().notices.join("\n"), problem === "auth" ? /fast\/same.*autenticación/ : /fast\/same.*no está disponible/);
});
