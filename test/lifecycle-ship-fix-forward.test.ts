// #115 · /omi-work ship en la TUI con la entrega fallida y «Si la entrega falla» = fix-forward auto. Git temporal real,
// GitHub y GitHub Actions falsos (sin red), KB en memoria. El arreglo va en un PR nuevo: el PR mergeado no se toca.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workflow } from "../src/harness/model.ts";
import { continuityFixture } from "./helpers/lifecycle-continuity.ts";
import { ghaShipWorld, shipTarget } from "./helpers/gha-ship-world.ts";

const enabled = (state: Workflow) => { assert.ok(state.version === 2 && state.lifecycle.status === "enabled", "lifecycle habilitado"); return state.lifecycle; };

test("fix-forward auto: la entrega falla, se abre el issue del arreglo sin preguntar y el lifecycle queda en pausa con el merge intacto", async t => {
	const world = ghaShipWorld("acme/app");
	const { f, gh } = await continuityFixture(t, { historical: true, lifecycle: world.ports, change: block => {
		block.review.mode = "auto"; block.land.mode = "auto";
		block.ship = { status: "configured", targets: [shipTarget({ action: "fix-forward", mode: "auto" })] };
	} });
	gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: gh.pull.head(), body: "" });
	await f.command("adopt"); await f.command("review"); await f.command("land");
	assert.equal((await f.state()).phase, "ship", f.messages.at(-1));
	const prompts = f.prompts.length, merges = gh.mutations.filter(m => m.includes("PUT")).length;

	await f.command("ship");
	const state = await f.state(), s = enabled(state);
	assert.equal(world.dispatches().length, 1, "una sola entrega: no se repite");
	assert.equal(s.deliveries?.at(-1)?.result.state, "failed");
	assert.equal(gh.issues.length, 1, "abre el issue del arreglo");
	assert.match(gh.issues[0]?.title ?? "", /^Fix-forward: la entrega de prod falló tras el PR #42/);
	assert.match(gh.issues[0]?.body ?? "", /no se reabre/);
	assert.equal(f.prompts.length, prompts, "auto no pregunta: ni el Ship ni el fix-forward");
	assert.ok(f.messages.some(m => /fix-forward auto/.test(m)), "auto avisa");
	assert.match(f.messages.at(-1) ?? "", new RegExp(`Fix-forward: ${gh.issues[0]?.url}`));
	assert.equal(state.status, "paused"); assert.equal(s.stage, "paused"); assert.match(state.blockedReason ?? "", /merge hecho, cambio no entregado/);
	assert.notEqual(state.phase, "delivered"); assert.equal(s.completion, undefined, "fallar no es entregar");
	assert.equal(gh.pull.merged, true); assert.equal(s.merges?.length, 1, "el merge queda intacto");
	assert.equal(gh.mutations.filter(m => m.includes("PUT")).length, merges, "no se vuelve a mergear");
	assert.ok(!gh.mutations.some(m => m[0] === "pr" && m[1] !== "ready"), "el PR mergeado no se reabre ni se edita");
});
