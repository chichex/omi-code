// #115 · /omi-work ship en la TUI con la entrega fallida y «Si la entrega falla» = fix-forward auto. Git temporal real,
// GitHub y GitHub Actions falsos (sin red), KB en memoria. El arreglo va en un PR nuevo: el PR mergeado no se toca.
import assert from "node:assert/strict";
import { writeFileSync, unlinkSync } from "node:fs";
import { test, type TestContext } from "node:test";
import type { Workflow } from "../src/harness/model.ts";
import { workflowPath } from "../src/harness/store.ts";
import { continuityFixture } from "./helpers/lifecycle-continuity.ts";
import { ghaShipWorld, shipTarget } from "./helpers/gha-ship-world.ts";

const enabled = (state: Workflow) => { assert.ok(state.version === 2 && state.lifecycle.status === "enabled", "lifecycle habilitado"); return state.lifecycle; };
/** El marcador del issue del arreglo: PR, merge (el GitHub falso mergea como ffff…) y destino. */
const MARKER = `<!-- omi-development:fix-forward pr=42 merge=${"f".repeat(40)} target=prod -->`;
/** Hasta el merge con fix-forward auto; el próximo /omi-work ship falla la entrega. */
async function mergedWithFixForward(t: TestContext) {
	const world = ghaShipWorld("acme/app");
	const fixture = await continuityFixture(t, { historical: true, lifecycle: world.ports, change: block => {
		block.review.mode = "auto"; block.land.mode = "auto";
		block.ship = { status: "configured", targets: [shipTarget({ action: "fix-forward", mode: "auto" })] };
	} });
	const { f, gh } = fixture;
	gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: gh.pull.head(), body: "" });
	await f.command("adopt"); await f.command("review"); await f.command("land");
	assert.equal((await f.state()).phase, "ship", f.messages.at(-1));
	return { ...fixture, world };
}
const fixForwards = (state: Workflow) => enabled(state).operations.filter(o => o.kind === "fix-forward");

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
	// Review #118: el issue es una operación fix-forward con su recibo, y cuenta en el tope de PRs de recuperación.
	assert.equal(gh.issues[0]?.body.split("\n")[0], MARKER, "el cuerpo empieza con su marcador");
	const [op] = fixForwards(state);
	assert.equal(op?.status === "confirmed" && op.receipt.outcome, "succeeded"); assert.equal(op?.status === "confirmed" && op.receipt.externalId, gh.issues[0]?.url, "el recibo es el issue");
	assert.equal(s.budget.fixForwardPRsUsed, 1, "1 de 1 PRs de recuperación usados");
});

// Review #118: el marcador sólo cuenta si el issue lo abrió la cuenta de gh, como las notas de OMI en el PR.
test("fix-forward: un issue con el marcador de otra cuenta no tapa el de OMI", async t => {
	const { f, gh } = await mergedWithFixForward(t);
	gh.issues.push({ title: "Copia", body: `${MARKER}\nNo abras otro`, url: "https://github.com/acme/app/issues/99", login: "mallory" });
	await f.command("ship");
	assert.equal(gh.issues.length, 2, "OMI abre el suyo"); assert.equal(gh.issues[1]?.login, undefined, "el nuevo es de la cuenta de gh");
	const [op] = fixForwards(await f.state());
	assert.equal(op?.status === "confirmed" && op.receipt.externalId, gh.issues[1]?.url, "el recibo es el de OMI, no el de mallory");
});

// Review #118: el issue se abre, pero guardar su recibo falla (otro proceso tiene el lock). Reintentar no abre otro.
test("fix-forward: si el issue se abrió y no se pudo registrar, /omi-work ship lo encuentra por su marcador, no abre otro ni repite la entrega", async t => {
	const { f, gh, world } = await mergedWithFixForward(t);
	const lock = `${workflowPath(f.checkout, 42)}.lock`;
	gh.afterIssue = () => { writeFileSync(lock, "otro proceso", { flag: "wx" }); gh.afterIssue = undefined; };
	await f.command("ship");
	assert.equal(gh.issues.length, 1);
	assert.ok(f.messages.some(m => /quedó abierto, pero no se pudo registrar[\s\S]*\/omi-work ship/.test(m)), "dice que quedó abierto y cómo seguir");
	assert.equal(fixForwards(await f.state())[0]?.status, "pending", "el fix-forward quedó sin cerrar");
	unlinkSync(lock);

	await f.command("ship");
	const state = await f.state(), s = enabled(state), ops = fixForwards(state);
	assert.equal(gh.issues.length, 1, "no abre otro issue"); assert.equal(gh.mutations.filter(m => m[0] === "issue").length, 1);
	assert.equal(world.dispatches().length, 1, "no repite la entrega");
	assert.equal(ops.length, 1, "la misma reserva"); assert.equal(ops[0]?.status === "confirmed" && ops[0].receipt.externalId, gh.issues[0]?.url);
	assert.equal(s.budget.fixForwardPRsUsed, 1);
	assert.equal(state.status, "paused"); assert.equal(s.stage, "paused");
	assert.match(f.messages.at(-1) ?? "", new RegExp(`Fix-forward: ${gh.issues[0]?.url}`));
});

// Review #118: sin poder leer GitHub, el fix-forward ya reservado (gastó su PR de recuperación) no deja la Ship activa con
// una operación sin cerrar y sólo «repetí /omi-work ship». Pausa; el fix-forward queda pendiente y ship lo reconcilia después.
for (const failing of ["la cuenta de gh", "la lista de issues"] as const) test(`fix-forward: si no se puede leer ${failing}, pausa con el fix-forward sin cerrar y /omi-work ship lo cierra después`, async t => {
	const { f, gh, world } = await mergedWithFixForward(t);
	const handle = gh.handle; let broken = true;
	const read = (args: string[]) => failing === "la cuenta de gh" ? args.at(-1) === "user" : args.some(a => a.startsWith("repos/acme/app/issues?"));
	gh.handle = (args, input) => broken && read(args) ? { code: 1, stdout: "HTTP/2.0 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{}" } : handle(args, input);
	await f.command("ship");
	let state = await f.state(), s = enabled(state);
	assert.equal(gh.issues.length, 0, "sin saber si ya está, no abre otro");
	assert.equal(fixForwards(state)[0]?.status, "pending", "el fix-forward queda sin cerrar");
	assert.equal(s.budget.fixForwardPRsUsed, 1);
	assert.equal(state.status, "paused"); assert.equal(s.stage, "paused", "no queda en ship, activa");
	assert.ok(f.messages.some(m => /no se pudo leer GitHub[\s\S]*en pausa con el fix-forward sin cerrar[\s\S]*\/omi-work ship/.test(m)), f.messages.at(-1));

	broken = false;
	await f.command("ship");
	state = await f.state(); s = enabled(state);
	const ops = fixForwards(state);
	assert.equal(gh.issues.length, 1, "ahora lo abre");
	assert.equal(ops.length, 1, "la misma reserva"); assert.equal(ops[0]?.status === "confirmed" && ops[0].receipt.externalId, gh.issues[0]?.url);
	assert.equal(world.dispatches().length, 1, "no repite la entrega"); assert.equal(s.budget.fixForwardPRsUsed, 1);
	assert.equal(state.status, "paused"); assert.equal(s.stage, "paused");
	assert.match(f.messages.at(-1) ?? "", new RegExp(`Fix-forward: ${gh.issues[0]?.url}`));
});

// Review #118: el cuerpo del issue empieza con un comentario HTML (el marcador). En el diálogo, la persona lo veía crudo.
test("fix-forward ask: el diálogo «Fix-forward de la entrega» muestra el fallo sin el marcador; el issue sí lo lleva", async t => {
	const world = ghaShipWorld("acme/app");
	const { f, gh } = await continuityFixture(t, { historical: true, lifecycle: world.ports, change: block => {
		block.review.mode = "auto"; block.land.mode = "auto";
		block.ship = { status: "configured", targets: [shipTarget({ action: "fix-forward", mode: "ask" })] };
	} });
	gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: gh.pull.head(), body: "" });
	await f.command("adopt"); await f.command("review"); await f.command("land");
	await f.command("ship");
	const dialog = f.prompts.lastIndexOf("Fix-forward de la entrega"), shown = f.confirmationDetails[dialog] ?? "";
	assert.ok(dialog >= 0, "ask pregunta");
	assert.match(shown, /La entrega del merge ffffffffffff \(PR #42\) en el destino `prod` falló/, "muestra el fallo");
	assert.doesNotMatch(shown, /<!--|-->|omi-development:/, "sin el comentario HTML");
	assert.equal(gh.issues.length, 1); assert.equal(gh.issues[0]?.body.split("\n")[0], MARKER, "el cuerpo del issue sigue empezando con el marcador");
});
