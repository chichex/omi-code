// El PR cambió en GitHub fuera de OMI: otro HEAD, otra base u otras ramas que las del sujeto. Releer, esperar o volver a
// correr /omi-work land no lo arreglan: la salida que existe es mergear en GitHub y registrarlo, o salir del trabajo.
// Es un dato aparte (no un texto que se compara) para distinguirlo de una lectura que falló por la red o por permisos.

/** Lo que OMI espera del PR: el sujeto vigente, con la base que fijó su último push (prBaseSha). */
export interface ExpectedPull { repo: string; number: number; headSha: string; baseSha: string; branch: string; base: string }
/** Lo que se compara de un PR leído de GitHub (PullSchema o los hechos Land). */
export interface ObservedPull { number: number; head: { sha: string; ref: string }; base: { sha: string; ref: string; repo: { full_name: string } } }
const short = (sha: string) => sha.slice(0, 12);
/** Qué cambió, para la persona, o undefined si es el mismo PR. Los SHA ya pasaron por el esquema; las ramas, que vienen de
 * GitHub, no se copian. Ej.: «base 9f2c4e1a0b3d, OMI espera a1b2c3d4e5f6». */
export function pullChange(pull: ObservedPull, expected: ExpectedPull): string | undefined {
 const changes = [
  ...(pull.number !== expected.number ? ["otro número de PR"] : []),
  ...(pull.head.sha !== expected.headSha ? [`HEAD ${short(pull.head.sha)}, OMI espera ${short(expected.headSha)}`] : []),
  ...(pull.base.sha !== expected.baseSha ? [`base ${short(pull.base.sha)}, OMI espera ${short(expected.baseSha)}`] : []),
  ...(pull.head.ref !== expected.branch ? ["otra rama del PR"] : []),
  ...(pull.base.ref !== expected.base ? ["otra rama base"] : []),
  ...(pull.base.repo.full_name.toLowerCase() !== expected.repo ? ["otro repo base"] : []),
 ];
 return changes.length ? changes.join("; ") : undefined;
}
/** Main se reescribió: su punta ya no contiene la base del PR. Un merge metería cambios que la Review no vio. */
export const baseRewritten = (base: string, branch: string, tip: string): string => `${branch} se reescribió: su punta ${short(tip)} ya no contiene la base del PR ${short(base)}`;
/** La salida que sí existe, la misma que da el cierre sin commit (SAME_HEAD_HELD): Land registra un merge externo. */
export const PR_CHANGED_EXIT = "Para mergearlo, mergeá en GitHub y corré /omi-work land, que registra el merge externo; si no, /omi-work stop.";
/** Review o Land frenan porque el PR cambió fuera de OMI, antes de reservar nada. La continuidad pausa con la salida real
 * («mergealo vos en GitHub»), nunca con «alcanza con volver a correr /omi-work land».
 * Ej.: «El PR #42 cambió en GitHub fuera de OMI (base 9f2c4e1a0b3d, OMI espera a1b2c3d4e5f6). Para mergearlo, …». */
export class PrChangedOutside extends Error {
 readonly changed: string;
 constructor(number: number, changed: string) { super(`El PR #${number} cambió en GitHub fuera de OMI (${changed}). ${PR_CHANGED_EXIT}`); this.name = "PrChangedOutside"; this.changed = changed; }
}
