// Inferencias: la decisión se toma por opciones en la TUI, sin convertirla en autorización.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Value } from "typebox/value";
import { InferenceInputSchema, parseWorkflow } from "../src/harness/model.ts";
import { developmentFixture } from "./helpers/development.ts";
import { DevelopmentSession } from "../src/tui/development-session.ts";
import { developmentInstructions } from "../src/tui/development-view.ts";
import { KEYS, typed } from "./helpers/questions.ts";

const legacy = { id: "Q1", kind: "what", question: "¿Qué alcance cubrimos?", recommended: "Sólo el bug", confidence: 20, irreversible: false, references: [] };
const choices = { ...legacy, options: [{ label: "Sólo el bug", description: "Corregir el valor" }, { label: "Bug y refactor", description: "Reordenar también" }], multiSelect: false };
async function pending(t: TestContext, inference: unknown = legacy) {
 const f = await developmentFixture(t); await f.start(); await f.readReference();
 await f.action({ action: "explored", exploration: { references: [{ path: "value.cjs", line: 1, detail: "Valor" }], findings: [], approach: "Corregir", missingFoundation: [], dependencies: [], disposition: "continue", reason: "Existe" } });
 await f.action({ action: "inferences", inferences: [inference] });
 return f;
}

test("inferencias: el esquema opcional conserva legacy y valida las opciones", () => {
 assert.equal(Value.Check(InferenceInputSchema, legacy), true);
 assert.equal(Value.Check(InferenceInputSchema, choices), true);
 assert.equal(Value.Check(InferenceInputSchema, { ...choices, multiSelect: true, freeText: false }), true);
 for (const options of [[], [{ label: "", description: "x" }], [{ label: "A" }]]) assert.equal(Value.Check(InferenceInputSchema, { ...choices, options }), false);
});

test("inferencias legacy: recomendada y otra respuesta, sin inventar alternativas ni pedir chat", async t => {
 const f = await pending(t);
 f.uiControl.questions = screen => {
  assert.match(screen, /1\. Sólo el bug \(Recomendada\)/);
  assert.match(screen, /2\. Escribir otra respuesta/);
  return ["1"];
 };
 await f.action({ action: "ask", id: "Q1" });
 const state = await f.state();
 assert.equal(state.inferences[0]?.answer, "Sólo el bug");
 assert.equal(state.inferences[0]?.resolution, "answered");
 assert.equal(f.asked.length, 1);
 assert.equal(state.approval, null);
 assert.equal(parseWorkflow(JSON.stringify(state)).inferences[0]?.answer, "Sólo el bug");
});

test("inferencias: selección única y libre preservan la respuesta string", async t => {
 for (const [keys, expected] of [[["2"], "Bug y refactor"], [["3", ...typed("  Otro alcance  "), KEYS.enter], "Otro alcance"]] as const) {
  const f = await pending(t, choices); f.uiControl.questions = () => keys;
  await f.action({ action: "ask", id: "Q1" });
  const state = await f.state(); assert.equal(state.inferences[0]?.answer, expected);
  assert.deepEqual(parseWorkflow(JSON.stringify(state)).inferences[0]?.options, choices.options);
 }
});

test("inferencias: selección múltiple explícita y respuesta libre opcional", async t => {
 const f = await pending(t, { ...choices, multiSelect: true, freeText: false });
 f.uiControl.questions = screen => { assert.doesNotMatch(screen, /Escribir otra respuesta/); return [KEYS.space, KEYS.down, KEYS.space, KEYS.enter]; };
 await f.action({ action: "ask", id: "Q1" });
 assert.equal((await f.state()).inferences[0]?.answer, "Sólo el bug\nBug y refactor");
});

test("inferencias: Enter vacío sigue pendiente hasta elegir Ninguna explícitamente", async t => {
 const f = await pending(t, { ...choices, multiSelect: true, freeText: false });
 const before = await f.state();
 f.uiControl.questions = () => [KEYS.enter];
 await f.action({ action: "ask", id: "Q1" });
 assert.deepEqual(await f.state(), before);
 assert.match(f.asked[0]!.join("\n"), /Elegí.*Ninguna/);
 f.uiControl.questions = screen => { assert.match(screen, /Ninguna de las opciones/); return ["3", KEYS.enter]; };
 await f.action({ action: "ask", id: "Q1" });
 assert.equal((await f.state()).inferences[0]?.answer, "Ninguna de las opciones");
 assert.equal((await f.state()).inferences[0]?.resolution, "answered");
});

test("inferencias: valida opciones al registrar sin escribir estado inválido", async t => {
 for (const invalid of [
  { ...choices, options: [choices.options[0]!, choices.options[0]!] },
  { ...choices, recommended: "No existe" },
  { ...choices, recommended: "Bug y refactor" },
 ]) {
  await assert.rejects(pending(t, invalid), /opciones|recomendada/i);
 }
});

test("inferencias: límite combinado inline conserva el texto para corregirlo", async t => {
 const f = await pending(t, { ...choices, multiSelect: true });
 const text = "x".repeat(3990);
 f.uiControl.questions = () => ["1", "4", ...typed(text), KEYS.enter, KEYS.enter, "1", KEYS.enter];
 await f.action({ action: "ask", id: "Q1" });
 const screens = f.asked[0]!;
 assert.match(screens.join("\n"), /4.000/);
 assert.equal((await f.state()).inferences[0]?.answer, text);
});

test("inferencias: answered usa apply y no adopta una revisión encolada distinta", async t => {
 const original = DevelopmentSession.prototype.apply;
 let answered = 0;
 t.mock.method(DevelopmentSession.prototype, "apply", async function (this: DevelopmentSession, ...args: Parameters<typeof original>) {
  if (args[0].type === "answered") {
   answered++;
   await original.call(this, { type: "pause", reason: "Cambió en la cola" }, args[1]);
  }
  return original.apply(this, args);
 });
 const f = await pending(t); f.uiControl.questions = () => ["1"];
 await assert.rejects(f.action({ action: "ask", id: "Q1" }), /cambió/i);
 assert.equal(answered, 1);
 assert.equal((await f.state()).inferences[0]?.resolution, "pending");
});

test("inferencias: cancelar o abortar deja la pregunta pendiente sin elegir la recomendada", async t => {
 for (const keys of [[KEYS.esc], [KEYS.ctrlC], []]) {
  const f = await pending(t); const before = await f.state(); f.uiControl.questions = () => keys;
  await f.action({ action: "ask", id: "Q1" });
  assert.deepEqual(await f.state(), before);
 }
 const f = await pending(t); const before = await f.state(); const abort = new AbortController();
 Reflect.set(f.context, "signal", abort.signal);
 f.uiControl.questions = () => { abort.abort(); return ["1"]; };
 await assert.rejects(f.action({ action: "ask", id: "Q1" }), /abort/i);
 assert.deepEqual(await f.state(), before);
});

test("inferencias: no guarda una respuesta si el estado cambió mientras estaba abierta", async t => {
 const f = await pending(t); const custom = f.context.ui.custom.bind(f.context.ui);
 f.context.ui.custom = async (...args) => { const result = await custom(...args); await f.action({ action: "pause", reason: "Acceso faltante" }); return result; };
 f.uiControl.questions = () => ["1"];
 await assert.rejects(f.action({ action: "ask", id: "Q1" }), /cambió/);
 assert.equal((await f.state()).inferences[0]?.resolution, "pending");
});

test("inferencias: RPC conserva input y el límite durable de 4000 caracteres", async t => {
 const f = await pending(t); Reflect.set(f.context, "mode", "rpc");
 f.remote.answer = "  Respuesta RPC  "; await f.action({ action: "ask", id: "Q1" });
 assert.equal((await f.state()).inferences[0]?.answer, "Respuesta RPC"); assert.equal(f.asked.length, 0);
 const long = await pending(t); Reflect.set(long.context, "mode", "rpc"); long.remote.answer = "x".repeat(4001);
 await assert.rejects(long.action({ action: "ask", id: "Q1" }), /4.000/);
 assert.equal((await long.state()).inferences[0]?.resolution, "pending");
});

test("inferencias: multiSelect o freeText sin options se rechazan al registrar", async t => {
 for (const invalid of [{ ...legacy, multiSelect: true }, { ...legacy, freeText: false }]) {
  await assert.rejects(pending(t, invalid), /options|opciones/i);
 }
});

test("guía: decide enseña options, multiSelect y freeText y approve pregunta con omi_ask", async t => {
 const f = await developmentFixture(t); await f.start();
 const state = await f.state();
 const decide = developmentInstructions({ ...state, phase: "decide" } as typeof state);
 for (const field of ["options", "multiSelect", "freeText"]) assert.match(decide, new RegExp(field));
 for (const field of Object.keys(InferenceInputSchema.properties).filter(key => ["options", "multiSelect", "freeText"].includes(key))) assert.match(decide, new RegExp(field));
 const approve = developmentInstructions({ ...state, phase: "approve" } as typeof state);
 assert.doesNotMatch(approve, /preguntá qué ajustar(?! con omi_ask)/);
 assert.match(approve, /omi_ask/);
});
