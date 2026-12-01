// #115 · /omi-work ship en la TUI con la entrega fallida y «Si la entrega falla» = rollback. Git temporal real, GitHub y
// GitHub Actions falsos (sin red), KB en memoria. La versión previa se captura antes del efecto de Ship; recuperar el
// servicio no es entregar el cambio.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import type { Workflow } from "../src/harness/model.ts";
import { continuityFixture } from "./helpers/lifecycle-continuity.ts";
import { ghaShipWorld, shipTarget, PREVIOUS } from "./helpers/gha-ship-world.ts";

const enabled = (state: Workflow) => { assert.ok(state.version === 2 && state.lifecycle.status === "enabled", "lifecycle habilitado"); return state.lifecycle; };
type Fixture = Awaited<ReturnType<typeof continuityFixture>>;
/** Hasta el merge por Land auto, con Ship por dispatch y «Si la entrega falla» = rollback. `prepare` corre antes del merge. */
async function shipFails(t: TestContext, world: ReturnType<typeof ghaShipWorld>, mode: "ask" | "auto" = "auto", prepare: (fixture: Fixture) => void = () => {}) {
	const fixture = await continuityFixture(t, { historical: true, lifecycle: world.ports, change: block => {
		block.review.mode = "auto"; block.land.mode = "auto";
		block.ship = { status: "configured", targets: [shipTarget({ action: "rollback", mode }, true)] };
	} });
	const { f, gh } = fixture;
	gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: gh.pull.head(), body: "" });
	prepare(fixture);
	await f.command("adopt"); await f.command("review"); await f.command("land");
	assert.equal((await f.state()).phase, "ship", f.messages.at(-1));
	return fixture;
}

test("rollback auto: la previa se captura antes del dispatch, el rollback se dispara una vez, queda registrado y no se marca entregado", async t => {
	const world = ghaShipWorld("acme/app", { previousRun: true, probes: () => ({ health: "pass", version: "not-configured" }) });
	const { f, gh } = await shipFails(t, world);
	const prompts = f.prompts.length;

	await f.command("ship");
	const state = await f.state(), s = enabled(state), ship = s.operations.find(o => o.kind === "ship");
	assert.deepEqual(world.log, [`probes ${PREVIOUS}`, "dispatch ship", `dispatch rollback ${PREVIOUS}`, `probes ${PREVIOUS}`], "previa sana antes del Ship; después, el rollback y su verificación");
	const baseline = s.recoveryBaselines?.[0];
	assert.equal(s.recoveryBaselines?.length, 1);
	assert.ok(baseline?.kind === "gha");
	assert.equal(baseline.beforeOperationId, ship?.id, "la previa precede al efecto de la operación ship");
	assert.equal(baseline.previousCommitSha, PREVIOUS); assert.equal(baseline.previousVersion, PREVIOUS, "el contrato del rollback usa el SHA como versión");
	assert.equal(baseline.deploymentId, "run:900"); assert.equal(baseline.integratedSha, gh.pull.mergeSha);

	const rollbacks = world.dispatches().filter(c => c.args.includes("action=rollback"));
	assert.equal(rollbacks.length, 1, "un solo dispatch del rollback");
	assert.ok(rollbacks[0]?.args.includes(`expected_previous_sha=${PREVIOUS}`)); assert.ok(rollbacks[0]?.args.includes(`previous_version=${PREVIOUS}`));
	assert.ok(rollbacks[0]?.args.includes(`expected_merge_sha=${gh.pull.mergeSha}`));
	const rollback = s.operations.find(o => o.kind === "rollback");
	assert.equal(rollback?.status === "confirmed" && rollback.receipt.outcome, "succeeded");
	assert.equal(rollback?.recoveryRequest?.previousCommitSha, PREVIOUS, "el claim durable guarda la previa");
	assert.equal(s.recoveryObservations?.length, 1); assert.equal(s.recoveryObservations?.[0]?.result.state, "recovered");

	assert.equal(f.prompts.length, prompts, "auto no pregunta");
	assert.ok(f.messages.some(m => /rollback auto/.test(m)), "auto avisa");
	assert.match(f.messages.at(-1) ?? "", /Rollback: el servicio volvió a/); assert.match(f.messages.at(-1) ?? "", /no está entregado/);
	assert.equal(state.status, "paused"); assert.equal(s.stage, "paused"); assert.match(state.blockedReason ?? "", /Servicio recuperado; merge no entregado/);
	assert.notEqual(state.phase, "delivered"); assert.equal(s.completion, undefined, "recuperar el servicio no es entregar el cambio");
	assert.equal(s.deliveries?.length, 1); assert.equal(s.deliveries?.[0]?.result.state, "failed");
	assert.equal(gh.pull.merged, true); assert.equal(s.merges?.length, 1);

	await f.command("ship");
	assert.equal(world.dispatches().length, 2, "volver a correr ship en pausa no redespacha nada");
});

test("sin deploy previo: la previa es el primer padre del merge squash, leído del checkout, y el rollback vuelve ahí", async t => {
	let parent = "";
	const world = ghaShipWorld("acme/app", { probes: () => ({ health: "pass", version: "not-configured" }), previous: () => parent });
	const { f } = await shipFails(t, world, "auto", ({ f, gh }) => {
		// El squash que hace GitHub: un commit nuevo sobre main, en el checkout como si se hubiera bajado.
		const git = (...args: string[]) => execFileSync("git", args, { cwd: f.checkout.root, encoding: "utf8" }).trim();
		parent = git("rev-parse", "main");
		gh.mergeAs = git("commit-tree", `${git("rev-parse", "HEAD")}^{tree}`, "-p", parent, "-m", "squash del PR #42");
	});

	await f.command("ship");
	const s = enabled(await f.state()), baseline = s.recoveryBaselines?.[0];
	assert.ok(baseline?.kind === "gha"); assert.equal(baseline.previousCommitSha, parent); assert.equal(baseline.deploymentId, "merge-parent");
	assert.deepEqual(world.log, [`probes ${parent}`, "dispatch ship", `dispatch rollback ${parent}`, `probes ${parent}`]);
	assert.equal(s.recoveryObservations?.[0]?.result.state, "recovered"); assert.equal(s.completion, undefined);
});

test("rollback sin verificador: no hay previa, la entrega falla y frena diciendo por qué, sin disparar el rollback", async t => {
	const world = ghaShipWorld("acme/app", { previousRun: true });
	const { f } = await shipFails(t, world);

	await f.command("ship");
	const state = await f.state(), s = enabled(state);
	assert.ok(f.messages.some(m => /sin versión previa para el rollback/.test(m) && /verificador/.test(m)), "avisa antes del Ship que no hay previa");
	assert.equal(s.recoveryBaselines, undefined);
	assert.equal(world.dispatches().length, 1, "sólo la entrega: el rollback no se dispara");
	assert.equal(s.operations.some(o => o.kind === "rollback"), false);
	assert.match(f.messages.at(-1) ?? "", /Frenó: Rollback sin la versión previa capturada antes del Ship \(.*verificador.*\)/);
	assert.equal(state.status, "paused"); assert.equal(s.completion, undefined);
});

test("rollback ask con un no: no se reserva ni se dispara nada y el lifecycle queda en pausa", async t => {
	const world = ghaShipWorld("acme/app", { previousRun: true, probes: () => ({ health: "pass", version: "not-configured" }) });
	const { f } = await shipFails(t, world, "ask");
	f.remote.confirmations = false;

	await f.command("ship");
	const state = await f.state(), s = enabled(state);
	assert.ok(f.prompts.some(p => /^Rollback de prod/.test(p)), "ask pregunta");
	assert.equal(s.recoveryBaselines?.length, 1, "la previa igual se captura antes del Ship");
	assert.equal(world.dispatches().filter(c => c.args.includes("action=rollback")).length, 0);
	assert.equal(s.operations.some(o => o.kind === "rollback"), false);
	assert.match(f.messages.at(-1) ?? "", /Rollback: no\. No se ejecutó nada/);
	assert.equal(state.status, "paused"); assert.equal(s.completion, undefined);
});
