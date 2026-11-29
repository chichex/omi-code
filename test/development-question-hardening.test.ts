import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DevelopmentSession } from "../src/tui/development-session.ts";
import type { WorkflowV2 } from "../src/harness/model.ts";
import { extraRound } from "../src/tui/development-extra-round.ts";
import { acceptRisk } from "../src/tui/development-accept-risk.ts";
import { shipLifecycle } from "../src/tui/development-lifecycle-ship.ts";
import { questionShipping } from "./helpers/development-question-ship.ts";

for (const action of [extraRound, acceptRisk]) for (const mode of ["rpc", "print"]) test(`${action.name}: ${mode} rechaza antes de revisar o preguntar`, async () => {
 const session = { restore() { assert.fail("Sin TUI no se adopta estado"); } } as unknown as DevelopmentSession;
 const ctx = { mode, hasUI: true } as unknown as ExtensionContext;
 await assert.rejects(action(session, ctx), /requiere la TUI interactiva/);
});

test("extraRound: el consumidor rechaza motivos largos aunque el backend omita validación inline", async () => {
 const controller = new AbortController(); let applied = 0;
 const session = { lifecycle: { signal: controller.signal }, restore: async () => {}, current: () => ({ phase: "verify", round: 3, maxRounds: 3 }), confirm: async () => true, emit() {}, assertUnchanged: async () => {}, apply: async () => { applied++; return { round: 3, maxRounds: 4 }; } } as unknown as DevelopmentSession;
 const ctx = { mode: "tui", hasUI: true, ui: { notify() {}, custom: async () => ({ status: "answered", answers: [{ id: "text", options: [], text: "x".repeat(2001) }] }) } } as unknown as ExtensionContext;
 await assert.rejects(extraRound(session, ctx), /demasiado largo/);
 assert.equal(applied, 0);
});

test("Ship GHA usa señal de lifecycle, no el abort del contexto de la pregunta OMI", async () => {
 const lifecycle = new AbortController(), context = new AbortController(); context.abort();
 let state = questionShipping("gha"), calls = 0;
 const session = { lifecycle: { signal: lifecycle.signal }, current: () => state, now: () => "2026-01-01T00:01:00Z", owner: "test", status: () => "Ship", emit() {}, confirm: async () => true, lifecyclePorts: {},
  githubRunner: { run: async (_command: string, _args: string[], options: { signal?: AbortSignal }) => { calls++; assert.equal(options.signal, lifecycle.signal); return { code: 1, stdout: "", stderr: "offline" }; } },
  update: async (_ctx: ExtensionContext, change: (saved: WorkflowV2) => WorkflowV2) => { state = change(state); return state; },
 } as unknown as DevelopmentSession;
 const ctx = { mode: "tui", hasUI: true, signal: context.signal, ui: { notify() {}, custom() { assert.fail("GHA no pregunta versión"); } } } as unknown as ExtensionContext;
 await shipLifecycle(session, ctx);
 assert.equal(calls, 1, "el contexto abortado no cancela la lectura GHA");
});
