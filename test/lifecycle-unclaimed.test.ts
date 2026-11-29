// R10: una reserva sin efecto reclamado la cierra cualquiera, salvo que otra sesión VIVA esté justo por reclamarla.
import assert from "node:assert/strict";
import { test } from "node:test";
import { UNCLAIMED_GRACE_MS, claimedWait, unclaimedWait } from "../src/harness/lifecycle-unclaimed.ts";
import type { EnabledLifecycle } from "../src/harness/lifecycle-state-schema.ts";
const reserved = "2026-01-01T00:00:00.000Z", t0 = Date.parse(reserved), op = { id: "review:1", history: [{ at: reserved }] };
const lifecycle = (segment?: { owner: string; mode: "active" | "human-wait" | "closed" }) => ({ segments: segment ? [{ id: "operation:review:1", elapsedMilliseconds: 0, chargedMilliseconds: 0, ...segment }] : [] }) as unknown as EnabledLifecycle;
test("otra sesión con la actividad abierta y una reserva reciente: espera y dice cuánto", () => {
 const message = unclaimedWait(lifecycle({ owner: "otra", mode: "active" }), op, "esta", t0 + 60_000); assert.ok(message); assert.match(message, /Esperá unos 4 min/);
});
test("un dueño muerto no bloquea para siempre: pasado el plazo se cierra", () => {
 assert.equal(unclaimedWait(lifecycle({ owner: "otra", mode: "active" }), op, "esta", t0 + UNCLAIMED_GRACE_MS), null);
 assert.equal(unclaimedWait(lifecycle({ owner: "otra", mode: "human-wait" }), op, "esta", t0 + UNCLAIMED_GRACE_MS + 1), null);
});
test("sin actividad abierta, con el dueño propio o con una fecha ilegible no hay a quién esperar", () => {
 assert.equal(unclaimedWait(lifecycle(), op, "esta", t0 + 1000), null);
 assert.equal(unclaimedWait(lifecycle({ owner: "otra", mode: "closed" }), op, "esta", t0 + 1000), null);
 assert.equal(unclaimedWait(lifecycle({ owner: "esta", mode: "active" }), op, "esta", t0 + 1000), null);
 assert.equal(unclaimedWait(lifecycle({ owner: "otra", mode: "active" }), { id: "review:1", history: [{ at: "basura" }] }, "esta", t0 + 1000), null);
});
test("R2-4: una operación reclamada con otra sesión viva y reciente espera; un dueño muerto, vencido o el propio no bloquean", () => {
 const message = claimedWait(lifecycle({ owner: "otra", mode: "active" }), op, "esta", t0 + 60_000); assert.ok(message); assert.match(message, /Esperá unos 4 min/); assert.match(message, /en curso/);
 assert.equal(claimedWait(lifecycle({ owner: "otra", mode: "active" }), op, "esta", t0 + UNCLAIMED_GRACE_MS), null);
 assert.equal(claimedWait(lifecycle({ owner: "esta", mode: "active" }), op, "esta", t0 + 1000), null);
 assert.equal(claimedWait(lifecycle(), op, "esta", t0 + 1000), null);
});
