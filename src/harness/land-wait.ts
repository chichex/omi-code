// Land espera a GitHub con plazo. Tras el push corren a la vez la Review (~3,5 min) y el CI requerido (~10,5 min):
// Land llegaba antes de que terminara el check, leía una vez y pausaba sin que nadie reintentara (#119, #122).
// Sólo lecturas: no reserva operaciones, no decide el merge y no gasta el presupuesto del lifecycle. La última palabra
// sigue siendo de landReadiness sobre una lectura completa.
import { setTimeout as sleep } from "node:timers/promises";
import type { LandFacts } from "./land-schema.ts";
import type { LandWaitVerdict } from "./lifecycle-land.ts";

/** Cada cuánto se mira GitHub y hasta cuándo, en ms. Los tests pasan un reloj falso; `now` es monotónico. */
export interface LandWaitPolicy { pollMs: number; limitMs: number; now: () => number; sleep: (milliseconds: number, signal: AbortSignal) => Promise<void> }
export const LAND_WAIT_POLICY: LandWaitPolicy = { pollMs: 20_000, limitMs: 30 * 60_000, now: () => performance.now(), sleep: (milliseconds, signal) => sleep(milliseconds, undefined, { signal }) };
/** Lecturas completas seguidas sin resultado que se toleran durante la espera (GitHub falla de a ratos); la siguiente corta. */
const TOLERATED_UNKNOWN_READS = 2;
/** La lectura completa no se pudo hacer (GitHub, el checkout). Land sólo leyó: no hay efecto que reconciliar. Quien llama
 * lo distingue de una cancelación o de una sesión que cambió, que no son lecturas fallidas. */
export class LandUnreadable extends Error {}
/** La lectura dice que el PR cambió fuera de OMI (otro HEAD, otra base, main reescrito): ni esperar ni releer lo arreglan.
 * Corta en esa lectura, sin tolerarla. El mensaje es qué cambió; quien llama da la salida (mergear en GitHub o salir). */
export class LandPrChanged extends Error {}
/** `changed`: qué cambió del PR fuera de OMI, si la lectura no se completó por eso. */
export type LandRead = { status: "observed"; facts: LandFacts } | { status: "unknown"; reason: string; changed?: string };
const unreadable = (read: { reason: string; changed?: string }) => read.changed ? new LandPrChanged(read.changed) : new LandUnreadable(read.reason);
export interface LandWaitPorts {
 signal: AbortSignal;
 /** Tira si la sesión cambió o se canceló. Se llama después de cada espera y de cada lectura. */
 guard: () => void;
 /** La lectura completa de Land (readGitHubLand): la única que decide. */
 readFull: () => Promise<LandRead>;
 /** Sondeo liviano (PR, statuses y check-runs) sobre los últimos hechos completos; undefined si no se pudo leer. */
 readLight: (facts: LandFacts) => Promise<LandFacts | undefined>;
 classify: (facts: LandFacts, blockedGrace: boolean) => LandWaitVerdict;
 progress: (text: string) => void;
}
/** `facts`: los de la última lectura completa, salvo un fallo que sólo vio el sondeo. `verdict`: el de la última lectura. */
export interface LandWaitOutcome { facts: LandFacts; verdict: LandWaitVerdict; expired: boolean }
const minutes = (milliseconds: number) => Math.floor(milliseconds / 60_000);
/** El motivo de la pausa al vencer el plazo. Ej.: «GitHub todavía no terminó `cierre` tras esperar 30 min». */
export function landWaitExpired(outcome: LandWaitOutcome, policy: Pick<LandWaitPolicy, "limitMs">): string {
 const reason = outcome.verdict.status === "listo" ? "GitHub no terminó" : outcome.verdict.reason;
 return `${reason} tras esperar ${minutes(policy.limitMs)} min`;
}
/** Mientras la lectura sea «pendiente», espera y vuelve a mirar. Un fallo corta enseguida: esperar no lo arregla.
 * El sondeo liviano sólo evita releer todo cada vez; cuando dice otra cosa que «pendiente», decide la lectura completa. */
export async function awaitLandFacts(policy: LandWaitPolicy, ports: LandWaitPorts): Promise<LandWaitOutcome> {
 // La primera lectura sin resultado corta como siempre: todavía no hay nada que esperar.
 // Antes, el guard: una lectura cortada por cancelar o por otra sesión no es una lectura fallida.
 const first = await ports.readFull(); ports.guard(); if (first.status !== "observed") throw unreadable(first);
 const started = policy.now(), deadline = started + policy.limitMs;
 let facts = first.facts, grace = true, unknown = 0, verdict = ports.classify(facts, grace);
 while (verdict.status === "pendiente") {
  // blocked con todo en verde puede ser un cálculo viejo de GitHub: se mira una vez más y después es fallo.
  if (verdict.grace) grace = false;
  const now = policy.now(); if (now >= deadline) return { facts, verdict, expired: true };
  ports.progress(`Land espera a GitHub: ${verdict.waiting} (${minutes(now - started)} min de ${minutes(policy.limitMs)})`);
  await policy.sleep(Math.min(policy.pollMs, deadline - now), ports.signal); ports.guard();
  const light = await ports.readLight(facts); ports.guard();
  const quick = light && ports.classify(light, grace);
  if (quick?.status === "pendiente") { verdict = quick; continue; }
  const again = await ports.readFull(); ports.guard();
  if (again.status !== "observed") {
   if (again.changed) throw unreadable(again);
   // Un PR cerrado o mergeado afuera ya no se relee completo (la lectura exige un PR abierto). El fallo del sondeo
   // alcanza para pausar: un fallo nunca habilita el merge, y landReadiness lo rechaza igual con esos hechos.
   if (light && quick?.status === "fallo") return { facts: light, verdict: quick, expired: false };
   if (++unknown > TOLERATED_UNKNOWN_READS) throw new LandUnreadable(again.reason);
   continue;
  }
  unknown = 0; facts = again.facts; verdict = ports.classify(facts, grace);
 }
 return { facts, verdict, expired: false };
}
