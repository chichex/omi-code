import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { agentDir } from "../src/core/paths.ts";
import type { ModelProfile } from "../src/harness/model-profiles.ts";
import { modelProfileStore } from "../src/tui/development-profile-store.ts";
import { developmentFixture } from "./helpers/development.ts";
import { acceptLifecycleConfig, fakeGitHub, lifecycleConfig, type FakeGitHub } from "./helpers/lifecycle.ts";
import { memoryKb } from "./helpers/mock-kb.ts";
import { autoContinuity } from "./helpers/lifecycle-continuity.ts";

const repo = "acme/app", issue = { issue: 42, url: `https://github.com/${repo}/issues/42` };
const model = (provider: string) => ({ provider, id: "same", contextWindow: 200_000, maxTokens: 20_000 });
const verifier = model("verify-provider"), reviewer = model("review-provider"), noauth = model("noauth"), bridge = model("claude-bridge");
// Un modelo que razona: los demás no declaran `reasoning` y su effort se acota a "off".
const thinker = { ...model("thinker"), reasoning: true };
const id = ({ provider, id }: ReturnType<typeof model>) => ({ provider, id });
const profiles: ModelProfile["models"] = { verify: id(verifier), reviewLocal: id(reviewer) };
const usage = { input: 10, output: 10, totalTokens: 20, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
async function fixture(t: TestContext, assignments: ModelProfile["models"], change?: Parameters<typeof lifecycleConfig>[1], orchestrator?: ModelProfile["orchestrator"]) {
	const kb = memoryKb({ products: [] });
	let gh: FakeGitHub | undefined;
	const f = await developmentFixture(t, { repo, kb, github: (args, input) => gh?.handle(args, input) });
	const models: string[] = [];
	const requests: string[] = [];
	// Lo que cada llamada aislada le pidió al proveedor: "proveedor:effort:tope".
	const calls: string[] = [];
	const tunable = { reply: (_body: string) => JSON.stringify({ verdict: "pass", findings: [] }) };
	Reflect.set(f.context, "model", model("base"));
	const find = f.context.modelRegistry.find;
	Reflect.set(f.context.modelRegistry, "find", (provider: string, id: string) => [verifier, reviewer, noauth, bridge, thinker, model("base")].find(m => m.provider === provider && m.id === id) ?? find(provider, id));
	Reflect.set(f.context.modelRegistry, "hasConfiguredAuth", (m: { provider: string }) => m.provider !== noauth.provider);
	Reflect.set(f.context.modelRegistry, "streamSimple", (selected: ReturnType<typeof model>, context: { tools?: unknown[]; messages: { content: { text: string }[] }[] }, options?: { reasoning?: string; maxTokens?: number }) => {
		models.push(selected.provider); assert.ok(!context.tools?.length, "llamada aislada sin herramientas");
		calls.push(`${selected.provider}:${options?.reasoning ?? "-"}:${options?.maxTokens ?? "-"}`);
		const body = context.messages[0]!.content[0]!.text;
		requests.push(body);
		return { result: async () => ({ role: "assistant", provider: selected.provider, model: selected.id, stopReason: "stop", usage, content: [{ type: "text", text: tunable.reply(body) }] }) };
	});
	await f.start(); await f.explore(); await f.action({ action: "planned", plan: { ...f.plan(), lenses: ["quality"] } }); await f.action({ action: "approve" });
	await f.action({ action: "step", id: "C1" });
	await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 2);\n');
	await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: "C1" });
	await f.write("value.cjs", "module.exports = 2;\n");
	await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: "C1" });
	await f.invoke("omi_workflow_commit", { stepId: "C1", paths: ["value.cjs", "test.cjs"], message: "fix: actualizar valor" });
	await f.invoke("omi_workflow_check", { kind: "verification", command: "node test.cjs", caseId: "D1" });
	if (Object.keys(assignments).length || orchestrator) {
		await modelProfileStore(agentDir(f.home)).pinSelection({ issue: issue.issue, url: issue.url, commonDir: f.checkout.commonDir }, { name: "Separado", ...(orchestrator ? { orchestrator } : {}), models: assignments });
		await f.attach();
	}
	const publish = async () => {
		await f.action({ action: "verified" }); await f.action({ action: "publish" });
		const state = await f.state(); assert.equal(state.publication.status, "opened", f.messages.join("\n"));
		assert.ok(state.publication.status === "opened");
		const head = state.publication.head;
		const mock = fakeGitHub(repo, f.checkout.root, { number: state.publication.number, branch: f.checkout.branch, draft: true, merged: false, mergeSha: null, head: () => head });
		gh = mock;
		await acceptLifecycleConfig(kb, f.home, f.checkout.root, lifecycleConfig(repo, change));
		return { mock, head };
	};
	return { f, models, requests, calls, tunable, publish };
}
const local: Parameters<typeof lifecycleConfig>[1] = block => { block.review.provider = { kind: "local" }; };

async function attempts(f: Awaited<ReturnType<typeof developmentFixture>>) {
	const state = await f.state(); assert.equal(state.version, 2);
	const { lifecycle } = state; assert.equal(lifecycle.status, "enabled", f.messages.join("\n"));
	assert.ok(lifecycle.status === "enabled"); return lifecycle.budget.attemptsUsed;
}

test("Verificar y Review local despachan modelos distintos; el diálogo y el recibo dicen el modelo físico", async t => {
	const { f, models, publish } = await fixture(t, profiles, local);
	await f.invoke("omi_workflow_lens", { lens: "quality" });
	assert.deepEqual(models, [verifier.provider]);
	await publish(); await f.command("adopt"); await f.command("review");
	assert.deepEqual(models, [verifier.provider, reviewer.provider]);
	assert.match(f.confirmationDetails.join("\n"), /review-provider\/same/);
	const state = await f.state(); assert.equal(state.version, 2);
	const { lifecycle } = state;
	assert.ok(lifecycle.status === "enabled");
	assert.equal(lifecycle.approvals.at(-1)?.reviewer, "review-provider/same");
});

test("el effort de la celda llega al lente y a Review local, que agranda su tope de salida", async t => {
	const { f, calls, publish } = await fixture(t, { verify: { ...id(thinker), thinking: "high" }, reviewLocal: { ...id(thinker), thinking: "low" } }, local);
	await f.invoke("omi_workflow_lens", { lens: "quality" });
	assert.deepEqual(calls, ["thinker:high:16384"]);
	await publish(); await f.command("adopt"); await f.command("review");
	assert.deepEqual(calls.slice(1), ["thinker:low:16384"], "con effort, pensar y responder comparten un tope mayor que 8192");
});

test("sin effort en el perfil, Review local no manda razonamiento y conserva su tope; el lente usa el de la sesión", async t => {
	const { f, calls, publish } = await fixture(t, { verify: id(thinker), reviewLocal: id(thinker) }, local);
	Reflect.set(f.context, "thinkingLevel", "medium");
	await f.invoke("omi_workflow_lens", { lens: "quality" });
	await publish(); await f.command("adopt"); await f.command("review");
	assert.deepEqual(calls, ["thinker:medium:16384", "thinker:-:8192"]);
});

test("una celda vacía hereda el effort del orquestador y un modelo que no razona lo acota a nada", async t => {
	const inherited = await fixture(t, {}, local, { ...id(thinker), thinking: "xhigh" });
	await inherited.f.invoke("omi_workflow_lens", { lens: "quality" });
	// xhigh no está en el mapa del modelo: se acota al más cercano que admite.
	assert.deepEqual(inherited.calls, ["thinker:high:16384"]);
	const plain = await fixture(t, { verify: { ...id(verifier), thinking: "high" } }, local);
	Reflect.set(plain.f.context, "thinkingLevel", "medium");
	await plain.f.invoke("omi_workflow_lens", { lens: "quality" });
	assert.deepEqual(plain.calls, ["verify-provider:-:16384"], "el effort pedido para un modelo sin razonamiento no cae al de la sesión");
});

for (const provider of ["missing", noauth.provider, bridge.provider]) test(`Review local bloquea ${provider} antes de pedir permiso o consumir un intento`, async t => {
	const { f, models, publish } = await fixture(t, { reviewLocal: { provider, id: "same" } }, local);
	await f.invoke("omi_workflow_lens", { lens: "quality" });
	assert.deepEqual(models, ["base"], "sin asignación de Verificar, conserva el modelo base");
	await publish(); await f.command("adopt"); await f.command("review");
	assert.equal(await attempts(f), 0);
	assert.ok(!f.prompts.some(p => /Review del PR/.test(p)));
	assert.deepEqual(models, ["base"]);
	assert.match(f.messages.at(-1) ?? "", new RegExp(`${provider}/same.*(?:no está disponible|autenticación|bridge incluido)`));
});

test("un lente con asignación sin autenticación no envía a Review local ni al base", async t => {
	const { f, models } = await fixture(t, { verify: id(noauth), reviewLocal: id(reviewer) });
	await assert.rejects(f.invoke("omi_workflow_lens", { lens: "quality" }), /Verificar.*noauth\/same.*autenticación/);
	assert.deepEqual(models, []);
	assert.equal((await f.state()).reviews.length, 0);
});

test("Review por GitHub no consulta el modelo local asignado", async t => {
	const { f, models, publish } = await fixture(t, { reviewLocal: id(noauth) });
	await f.invoke("omi_workflow_lens", { lens: "quality" });
	const { mock } = await publish(); await f.command("adopt"); await f.command("review");
	assert.equal(await attempts(f), 1);
	assert.ok(mock.reads.some(p => /\/reviews/.test(p)));
	assert.deepEqual(mock.mutations, []);
	assert.deepEqual(models, ["base"]);
});

test("GHA conserva workflow y ref aunque Review local tenga un modelo inválido", async t => {
	const { f, models, publish } = await fixture(t, { reviewLocal: id(noauth) }, block => {
		block.review.provider = { kind: "gha", workflow: "review.yml", ref: "main", contract: "omi-review-v1" };
	});
	await f.invoke("omi_workflow_lens", { lens: "quality" });
	const { mock } = await publish(); await f.command("adopt"); await f.command("review");
	assert.match(f.confirmationDetails.join("\n"), /review\.yml@main \(workflow_dispatch\)/);
	assert.ok(mock.reads.some(p => p.includes("review.yml")), "llega al workflow configurado, que este doble no publica");
	assert.deepEqual(mock.mutations, []);
	assert.deepEqual(models, ["base"]);
});

test("el asesor de alcance automático usa Review local aun con reviews de GitHub", async t => {
	const { f, models, tunable, publish } = await fixture(t, { reviewLocal: id(reviewer) }, block => {
		block.continuity = { ...autoContinuity, land: "manual" }; block.review.mode = "auto"; block.corrections.mode = "auto";
	});
	await f.invoke("omi_workflow_lens", { lens: "quality" });
	const { mock, head } = await publish();
	mock.inline.push({ id: 501, body: "Cubrir el valor aprobado", commit_id: head, path: "value.cjs", line: 1 });
	tunable.reply = body => {
		const prompt = JSON.parse(body) as { findings: { id: string }[] };
		return JSON.stringify({ verdict: "pass", findings: prompt.findings.map(f => ({ id: f.id, withinScope: true, risk: "low", humanRequired: false, reason: "Corregir el valor dentro de la receta" })) });
	};
	await f.command("adopt");
	assert.deepEqual(models, ["base", reviewer.provider]);
	assert.equal((await f.state()).phase, "implement");
	assert.deepEqual(mock.mutations, []);
});
