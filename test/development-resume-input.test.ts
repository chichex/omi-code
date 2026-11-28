// Pedido del dueño (2026-11-28), tras #102: con el trabajo pausado, escribir en el chat no reanudaba nada y la
// persona tenía que saber que existía /omi-work resume. Ahora OMI le pregunta en la TUI si reanudar.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { developmentFixture } from "./helpers/development.ts";

type Fixture = Awaited<ReturnType<typeof developmentFixture>>;
const KICKOFF = /^Continuá el harness de desarrollo activo/;
const dialogs = (f: Fixture) => f.selects.filter((s) => /está pausado/.test(s.title));
const choose = (f: Fixture, option: string | undefined) => { f.uiControl.select = (_title, options) => options.find((o) => o === option); };
const say = (f: Fixture, text: string, extra: Record<string, unknown> = {}) => f.emit("input", { type: "input", text, source: "interactive", ...extra });
const handled = (result: unknown) => !!result && typeof result === "object" && "action" in result && result.action === "handled";

async function paused(t: TestContext): Promise<Fixture> {
	const f = await developmentFixture(t); await f.start(); await f.explore();
	await f.action({ action: "pause", reason: "Falta el acceso a la base de staging" });
	assert.equal((await f.state()).status, "paused");
	return f;
}

test("resume_input: con el trabajo pausado, un mensaje de la persona pregunta en la TUI; Reanudar lo reanuda y el mensaje sigue al modelo", async (t) => {
	const f = await paused(t); choose(f, "Reanudar"); const sent = f.messages.length;
	const result = await say(f, "ya tenés el acceso, seguí");
	const [dialog, ...more] = dialogs(f);
	assert.ok(dialog, "OMI pregunta en la TUI"); assert.equal(more.length, 0);
	assert.equal(dialog.title, "El trabajo #42 está pausado: Falta el acceso a la base de staging. ¿Reanudar?");
	assert.deepEqual(dialog.options, ["Reanudar", "Seguir pausado"]);
	assert.equal(handled(result), false, "el mensaje de la persona sigue al modelo");
	const state = await f.state();
	assert.equal(state.status, "active"); assert.equal(state.phase, "recipe");
	assert.ok(!f.messages.slice(sent).some((m) => KICKOFF.test(m)), "el turno lo arranca el mensaje de la persona, no otro mensaje de OMI");
	assert.ok(f.activeTools().includes("omi_workflow"), "las tools del harness quedan para el turno");
});

test("resume_input: Seguir pausado, o cerrar el diálogo, deja el trabajo pausado y el mensaje sigue como hoy", async (t) => {
	const f = await paused(t);
	for (const option of ["Seguir pausado", undefined]) {
		choose(f, option);
		const result = await say(f, "¿qué falta para seguir?");
		assert.equal(handled(result), false, String(option));
		assert.equal((await f.state()).status, "paused", String(option));
	}
	assert.equal(dialogs(f).length, 2, "pregunta en cada mensaje de la persona mientras siga pausado");
});

test("resume_input: no pregunta por un mensaje de una extensión, con un turno en curso, ni con el trabajo activo o fuera del harness", async (t) => {
	const f = await paused(t); choose(f, "Reanudar");
	await f.emit("input", { type: "input", text: "Continuá", source: "extension" });
	await say(f, "seguí", { streamingBehavior: "steer" });
	assert.equal(dialogs(f).length, 0); assert.equal((await f.state()).status, "paused");
	await f.command("resume"); assert.equal((await f.state()).status, "active", "/omi-work resume sigue existiendo");
	await say(f, "seguí con la receta");
	assert.equal(dialogs(f).length, 0, "un trabajo activo no pregunta");
	await f.command("pause"); await f.command("stop");
	await say(f, "otra cosa");
	assert.equal(dialogs(f).length, 0, "después de /omi-work stop el chat es el normal");
});

test("resume_input: Reanudar hace las mismas comprobaciones que /omi-work resume: un pedido editado vuelve a Explorar", async (t) => {
	const f = await paused(t); choose(f, "Reanudar");
	f.remote.body = f.remote.body.replace("El resultado esperado es 2.", "El resultado esperado es 3.");
	const result = await say(f, "seguí");
	assert.equal(handled(result), false);
	const state = await f.state();
	assert.equal(state.phase, "explore"); assert.equal(state.recipe, null);
	assert.ok(f.messages.some((m) => /El pedido cambió/.test(m)), "avisa como /omi-work resume");
});
