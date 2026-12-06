// Land espera a GitHub con plazo (#119, #122): el bucle con reloj falso, sin red ni sesión.
import assert from "node:assert/strict";
import { test } from "node:test";
import { awaitLandFacts, landWaitExpired, LandPrChanged, LandUnreadable, LAND_WAIT_POLICY, type LandRead, type LandWaitPolicy, type LandWaitPorts } from "../src/harness/land-wait.ts";
import type { LandFacts } from "../src/harness/land-schema.ts";
import type { LandWaitVerdict } from "../src/harness/lifecycle-land.ts";

const sha = "b".repeat(40), base = "a".repeat(40);
/** Hechos mínimos con una marca en `problems[0]`: la clasificación falsa la lee. Ej.: «pendiente», «listo». */
function marked(mark: string): LandFacts {
 return { complete: true, localVerified: true, baseUpToDate: true, reviewerPermissions: [], repo: "acme/app", number: 42, headSha: sha, baseSha: base, contentHash: "c".repeat(64),
  pull: { number: 42, state: "open", draft: false, merged: false, merge_commit_sha: null, mergeable: true, mergeable_state: "clean", user: { login: "author" }, head: { sha, ref: "feat/work", repo: { full_name: "acme/app" } }, base: { sha: base, ref: "main", repo: { full_name: "acme/app" } } },
  checkState: "success", checks: [], findings: [], reviews: [], problems: [mark], protection: { status: "known", requiredChecks: [], requiredReviewCount: 0, constraints: [], allowedMethods: ["squash"], actorCanPush: true } };
}
const classify = (facts: LandFacts, grace: boolean): LandWaitVerdict => {
 const mark = facts.problems[0];
 if (mark === "pendiente") return { status: "pendiente", reason: "GitHub todavía no terminó `cierre`", waiting: "`cierre` en curso" };
 if (mark === "blocked") return grace ? { status: "pendiente", reason: "GitHub bloquea el merge (estado `blocked`)", waiting: "confirma el bloqueo", grace: true } : { status: "fallo", reason: "GitHub bloquea el merge con todo en verde" };
 if (mark === "fallo") return { status: "fallo", reason: "Falló el check `cierre`" };
 return { status: "listo" };
};
function harness(full: (LandRead | "throw")[], light: (LandFacts | undefined)[] = [], policy: Partial<LandWaitPolicy> = {}) {
 let clock = 0; const log = { full: 0, light: 0, sleeps: [] as number[], progress: [] as string[] };
 const controller = new AbortController();
 const ports: LandWaitPorts = { signal: controller.signal, guard: () => controller.signal.throwIfAborted(), classify,
  readFull: async () => { const next = full[Math.min(log.full++, full.length - 1)]; if (!next || next === "throw") throw new Error("no debería leer"); return next; },
  readLight: async () => light[Math.min(log.light++, Math.max(light.length - 1, 0))],
  progress: text => { log.progress.push(text); } };
 const wait: LandWaitPolicy = { pollMs: 20_000, limitMs: 30 * 60_000, now: () => clock, sleep: async (ms, signal) => { signal.throwIfAborted(); log.sleeps.push(ms); clock += ms; }, ...policy };
 return { ports, wait, log, controller, advance: (ms: number) => { clock += ms; } };
}
const seen = (mark: string): LandRead => ({ status: "observed", facts: marked(mark) });

test("la política por defecto sondea cada 20 s y espera hasta 30 min", () => {
 assert.equal(LAND_WAIT_POLICY.pollMs, 20_000); assert.equal(LAND_WAIT_POLICY.limitMs, 30 * 60_000);
});

test("listo en la primera lectura: no espera ni muestra avance", async () => {
 const h = harness([seen("listo")]);
 const out = await awaitLandFacts(h.wait, h.ports);
 assert.equal(out.verdict.status, "listo"); assert.equal(out.expired, false);
 assert.deepEqual(h.log.sleeps, []); assert.deepEqual(h.log.progress, []); assert.equal(h.log.full, 1);
});

test("fallo en la primera lectura: corta enseguida, sin esperar", async () => {
 const h = harness([seen("fallo")]);
 const out = await awaitLandFacts(h.wait, h.ports);
 assert.equal(out.verdict.status, "fallo"); assert.deepEqual(h.log.sleeps, []);
});

test("pendiente y después listo: el sondeo liviano espera y la lectura completa decide", async () => {
 // Dos sondeos livianos siguen pendientes; el tercero cambia y recién ahí se relee todo.
 const h = harness([seen("pendiente"), seen("listo")], [marked("pendiente"), marked("pendiente"), marked("listo")]);
 const out = await awaitLandFacts(h.wait, h.ports);
 assert.equal(out.verdict.status, "listo"); assert.equal(out.expired, false);
 assert.equal(out.facts.problems[0], "listo", "devuelve los hechos de la lectura completa");
 assert.equal(h.log.full, 2); assert.equal(h.log.light, 3); assert.deepEqual(h.log.sleeps, [20_000, 20_000, 20_000]);
 assert.deepEqual(h.log.progress, ["Land espera a GitHub: `cierre` en curso (0 min de 30)", "Land espera a GitHub: `cierre` en curso (0 min de 30)", "Land espera a GitHub: `cierre` en curso (0 min de 30)"]);
});

test("el avance dice cuántos minutos van del plazo", async () => {
 const h = harness([seen("pendiente"), seen("listo")], [marked("pendiente"), marked("pendiente"), marked("pendiente"), marked("pendiente"), marked("pendiente"), marked("pendiente"), marked("pendiente"), marked("pendiente"), marked("pendiente"), marked("listo")]);
 await awaitLandFacts(h.wait, h.ports);
 assert.equal(h.log.progress.at(-1), "Land espera a GitHub: `cierre` en curso (3 min de 30)");
});

test("sin sondeo liviano, relee todo", async () => {
 const h = harness([seen("pendiente"), seen("pendiente"), seen("listo")], [undefined]);
 const out = await awaitLandFacts(h.wait, h.ports);
 assert.equal(out.verdict.status, "listo"); assert.equal(h.log.full, 3);
});

test("plazo vencido: devuelve el último motivo pendiente y el texto dice cuánto esperó", async () => {
 const h = harness([seen("pendiente")], [marked("pendiente")]);
 const out = await awaitLandFacts(h.wait, h.ports);
 assert.equal(out.expired, true); assert.equal(out.verdict.status, "pendiente");
 assert.equal(h.log.sleeps.reduce((a, b) => a + b, 0), 30 * 60_000, "no duerme más allá del plazo");
 assert.equal(landWaitExpired(out, h.wait), "GitHub todavía no terminó `cierre` tras esperar 30 min");
});

test("blocked con todo en verde: un solo sondeo de gracia y después es fallo", async () => {
 const h = harness([seen("blocked"), seen("blocked")], [marked("blocked")]);
 const out = await awaitLandFacts(h.wait, h.ports);
 assert.equal(out.verdict.status, "fallo"); assert.equal(h.log.sleeps.length, 1); assert.equal(h.log.full, 2);
});

test("la primera lectura sin resultado corta como antes, con su motivo", async () => {
 const h = harness([{ status: "unknown", reason: "Lectura Land incompleta" }]);
 await assert.rejects(awaitLandFacts(h.wait, h.ports), /Lectura Land incompleta/);
 assert.deepEqual(h.log.sleeps, []);
});

test("durante la espera tolera hasta 2 lecturas sin resultado seguidas", async () => {
 const unknown: LandRead = { status: "unknown", reason: "Lectura Land incompleta" };
 const ok = harness([seen("pendiente"), unknown, unknown, seen("listo")], [undefined]);
 assert.equal((await awaitLandFacts(ok.wait, ok.ports)).verdict.status, "listo");
 const bad = harness([seen("pendiente"), unknown, unknown, unknown, seen("listo")], [undefined]);
 await assert.rejects(awaitLandFacts(bad.wait, bad.ports), /Lectura Land incompleta/);
 assert.equal(bad.log.full, 4, "la tercera seguida corta");
 // Una lectura buena en el medio reinicia la cuenta.
 const mixed = harness([seen("pendiente"), unknown, unknown, seen("pendiente"), unknown, unknown, seen("listo")], [undefined]);
 assert.equal((await awaitLandFacts(mixed.wait, mixed.ports)).verdict.status, "listo");
});

// Land sólo leyó: quien llama distingue «no se pudo leer» (pausa «Land no listo», sin efecto incierto) de un corte de la
// sesión o una cancelación, que no son lecturas fallidas.
test("una lectura que no se pudo hacer corta con LandUnreadable y su motivo; cancelar no", async () => {
 const unknown: LandRead = { status: "unknown", reason: "Lectura Land incompleta: GitHub respondió HTTP 403" };
 const first = harness([unknown]), during = harness([seen("pendiente"), unknown, unknown, unknown], [undefined]);
 for (const h of [first, during]) await assert.rejects(awaitLandFacts(h.wait, h.ports), (error: unknown) => error instanceof LandUnreadable && error.message === unknown.reason);
 // Cancelar durante la lectura: la lectura vuelve sin resultado, pero corta la cancelación, no «no se pudo leer».
 for (const reads of [[unknown], [seen("pendiente"), unknown]]) {
  const cancelled = harness(reads, [undefined]), read = cancelled.ports.readFull;
  cancelled.ports.readFull = async () => { const out = await read(); if (out.status === "unknown") cancelled.controller.abort(); return out; };
  await assert.rejects(awaitLandFacts(cancelled.wait, cancelled.ports), (error: unknown) => !(error instanceof LandUnreadable));
 }
});

// El PR cambió fuera de OMI (HEAD, base o rama base): releer no lo arregla. Corta en esa lectura, sin tolerarla, con
// LandPrChanged y lo que cambió; quien llama da la salida real (mergear en GitHub o /omi-work stop).
test("una lectura que dice que el PR cambió corta enseguida con LandPrChanged, también durante la espera", async () => {
 const changed: LandRead = { status: "unknown", reason: "Lectura Land incompleta: Cambió la identidad/HEAD/base del PR", changed: "base 999999999999, OMI espera aaaaaaaaaaaa" };
 const first = harness([changed]), during = harness([seen("pendiente"), changed, seen("listo")], [undefined]);
 for (const h of [first, during]) await assert.rejects(awaitLandFacts(h.wait, h.ports), (error: unknown) => error instanceof LandPrChanged && error.message === changed.changed);
 assert.equal(during.log.full, 2, "no tolera otra lectura");
});

test("PR mergeado afuera durante la espera: el sondeo muestra el fallo aunque la lectura completa ya no pueda releerlo", async () => {
 const unknown: LandRead = { status: "unknown", reason: "Lectura Land incompleta" };
 const h = harness([seen("pendiente"), unknown], [marked("fallo")]);
 const out = await awaitLandFacts(h.wait, h.ports);
 assert.equal(out.verdict.status, "fallo"); assert.equal(out.expired, false); assert.equal(out.facts.problems[0], "fallo");
 assert.equal(h.log.full, 2, "igual intenta la lectura completa primero");
});

test("una señal abortada corta la espera enseguida y no vuelve a leer", async () => {
 const h = harness([seen("pendiente"), seen("listo")], [marked("pendiente")], {
  sleep: (_ms, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); }),
 });
 h.ports.progress = () => { queueMicrotask(() => h.controller.abort()); };
 await assert.rejects(awaitLandFacts(h.wait, h.ports), (error: unknown) => error instanceof Error && error.name === "AbortError");
 assert.equal(h.log.full, 1); assert.equal(h.log.light, 0);
});

test("la sesión que cambió durante la espera corta sin otra lectura", async () => {
 const h = harness([seen("pendiente"), seen("listo")], [marked("listo")]);
 let calls = 0; h.ports.guard = () => { if (++calls >= 1) throw new Error("La sesión cambió; se descartó la acción pendiente."); };
 await assert.rejects(awaitLandFacts(h.wait, h.ports), /La sesión cambió/);
 assert.equal(h.log.light, 0); assert.equal(h.log.full, 1);
});
