// Una operación reservada que nunca reclamó su efecto no salió: se cierra como fallida. La única duda es si otra sesión VIVA está
// justo por reclamarlo. Esa sesión tiene abierto el segmento de actividad `operation:<id>` con otro dueño: se le da un plazo corto.
// Un dueño muerto no bloquea para siempre: pasado el plazo se cierra. Cerrarla por debajo de una sesión viva no repite nada,
// porque el reclamo exige la operación `pending`.
import type { EnabledLifecycle } from "./lifecycle-state-schema.ts";
export const UNCLAIMED_GRACE_MS = 5 * 60 * 1000;
export function unclaimedWait(s: EnabledLifecycle, op: { id: string; history: readonly { at: string }[] }, owner: string, now: number): string | null {
 const segment = s.segments.find(x => x.id === `operation:${op.id}`);
 if (!segment || segment.mode === "closed" || segment.owner === owner) return null;
 const reserved = Date.parse(op.history[0]?.at ?? "");
 if (!Number.isFinite(reserved) || !Number.isFinite(now) || now - reserved >= UNCLAIMED_GRACE_MS) return null;
 const minutes = Math.max(1, Math.ceil((UNCLAIMED_GRACE_MS - (now - reserved)) / 60000));
 return `La operación ${op.id} la reservó otra sesión hace poco y puede estar por enviar su efecto. Esperá unos ${minutes} min y repetí el comando: si esa sesión murió, se cierra sola.`;
}
/** Una operación RECLAMADA (ya salió o está saliendo): la lectura que la cierra como fallida puede pisar la confirmación de una sesión viva. Mismo plazo y mismo dueño; sin latido, un dueño muerto se espera hasta el plazo. */
export function claimedWait(s: EnabledLifecycle, op: { id: string; history: readonly { at: string }[] }, owner: string, now: number): string | null {
 const wait = unclaimedWait(s, op, owner, now);
 return wait && wait.replace(/^La operación (\S+) la reservó otra sesión hace poco y puede estar por enviar su efecto\./, "La operación $1 la tiene en curso otra sesión (reservada hace poco) y puede estar por confirmar su efecto.");
}
