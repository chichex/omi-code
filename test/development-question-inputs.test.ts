import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DevelopmentSession } from "../src/tui/development-session.ts";
import { extraRound } from "../src/tui/development-extra-round.ts";
import { answerCustom, KEYS, typed } from "./helpers/questions.ts";
import { askDeployedVersion } from "../src/tui/development-question-inputs.ts";
import { shipLifecycle } from "../src/tui/development-lifecycle-ship.ts";
import type { WorkflowV2 } from "../src/harness/model.ts";
import { questionShipping } from "./helpers/development-question-ship.ts";

// Un motivo es un dato: nunca reemplaza la confirmación anterior ni sobrevive a un abort.
function roundQuestion(keys: readonly string[], confirm = true) {
	const controller = new AbortController();
	let applied = 0, questions = 0, inputs = 0;
	const screens: string[] = [];
	const state = { phase: "verify", round: 3, maxRounds: 3 };
	const session = { lifecycle: { signal: controller.signal }, restore: async () => {}, current: () => state,
		confirm: async () => confirm, emit: () => {}, assertUnchanged: async () => {},
		apply: async () => { applied++; return { ...state, maxRounds: 4 }; },
	} as unknown as DevelopmentSession;
	const ctx = { mode: "tui", hasUI: true, ui: { notify: () => {},
		input: async () => { inputs++; return "motivo desnudo"; },
		custom: async (factory: Parameters<typeof answerCustom>[0]) => {
			questions++; const result = await answerCustom(factory, () => keys); screens.push(...result.screens); return result.value;
		},
	} } as unknown as ExtensionContext;
	return { controller, screens, ctx, session, counts: () => ({ applied, questions, inputs }) };
}

test("motivo de vuelta ofrece cancelar y texto explícito, sin input ni selección predeterminada", async () => {
	const f = roundQuestion([KEYS.enter]);
	assert.equal(await extraRound(f.session, f.ctx), false);
	assert.deepEqual(f.counts(), { applied: 0, questions: 1, inputs: 0 });
	assert.match(f.screens[0]!, /Cancelar/); assert.match(f.screens[0]!, /Escribir otra respuesta/);
	assert.doesNotMatch(f.screens[0]!, /Recomendada/);
});

test("motivo no autoriza una vuelta sin confirmación previa", async () => {
	const f = roundQuestion(["2", KEYS.enter, ...typed("motivo"), KEYS.enter], false);
	assert.equal(await extraRound(f.session, f.ctx), false);
	assert.deepEqual(f.counts(), { applied: 0, questions: 0, inputs: 0 });
});

test("motivo con abort de contexto no aplica una vuelta", async () => {
	const f = roundQuestion(["2", KEYS.enter, ...typed("motivo"), KEYS.enter]);
	const cancellation = new AbortController(); cancellation.abort();
	Object.assign(f.ctx, { signal: cancellation.signal });
	assert.equal(await extraRound(f.session, f.ctx), false);
	assert.equal(f.counts().applied, 0);
});

for (const keys of [["1", KEYS.enter], [KEYS.esc], ["2", KEYS.enter, ...typed("   "), KEYS.enter], ["2", KEYS.enter, KEYS.esc, KEYS.esc]]) {
	test(`motivo se puede cancelar sin aplicar: ${JSON.stringify(keys)}`, async () => {
		const f = roundQuestion(keys);
		assert.equal(await extraRound(f.session, f.ctx), false);
		assert.equal(f.counts().applied, 0);
		assert.equal(f.counts().inputs, 0);
	});
}

test("abort tras escribir pero durante la revalidación impide sumar vuelta", async () => {
	const f = roundQuestion(["2", KEYS.enter, ...typed("motivo"), KEYS.enter]);
	f.session.assertUnchanged = async () => { f.controller.abort(); };
	await assert.rejects(extraRound(f.session, f.ctx), { name: "AbortError" });
	assert.equal(f.counts().applied, 0);
});

test("versión TUI ofrece No verificar o texto explícito, sin valor inventado ni recomendación", async () => {
	const f = roundQuestion(["2", KEYS.enter, ...typed(" 1.2.3 "), KEYS.enter]);
	assert.equal(await askDeployedVersion(f.ctx, "api/stage", f.controller.signal), "1.2.3");
	assert.match(f.screens[0]!, /No verificar/); assert.match(f.screens[0]!, /Escribir otra respuesta/);
	assert.doesNotMatch(f.screens[0]!, /Recomendada|1\.1\.0/);
	assert.equal(f.counts().inputs, 0);
});

test("versión RPC conserva input de Pi sin montar componentes propios", async () => {
	const f = roundQuestion([]); Object.assign(f.ctx, { mode: "rpc" });
	assert.equal(await askDeployedVersion(f.ctx, "api/stage", f.controller.signal), "motivo desnudo");
	assert.deepEqual(f.counts(), { applied: 0, questions: 0, inputs: 1 });
	f.controller.abort();
	assert.equal(await askDeployedVersion(f.ctx, "api/stage", f.controller.signal), undefined);
	assert.equal(f.counts().inputs, 1);
});

for (const keys of [["1", KEYS.enter], [KEYS.esc], [KEYS.enter], ["2", KEYS.enter, ...typed("  "), KEYS.enter]]) {
	test(`Ship sin versión queda unknown sin consultar OMI: ${JSON.stringify(keys)}`, async () => {
		const f = roundQuestion(keys); let state = questionShipping();
		const session = { ...f.session, current: () => state, now: () => "2026-01-01T00:01:00Z", owner: "test", status: () => "Ship", emit: () => {},
			update: async (_ctx: ExtensionContext, change: (saved: WorkflowV2) => WorkflowV2) => { state = change(state); return state; },
			lifecyclePorts: { omi: () => { assert.fail("Sin versión no se consulta ni se construye el cliente OMI"); } },
		} as unknown as DevelopmentSession;
		await shipLifecycle(session, f.ctx);
		assert.equal(state.lifecycle.status, "enabled");
		if (state.lifecycle.status !== "enabled") assert.fail("lifecycle deshabilitado");
		assert.equal(state.lifecycle.stage, "ship");
		assert.equal(state.lifecycle.completion, undefined);
		assert.match(JSON.stringify(state.lifecycle), /Sin versión a verificar: no se consultó OMI/);
		assert.match(JSON.stringify(state.lifecycle), /unknown/);
		assert.equal(f.counts().inputs, 0);
	});
}
