// Estados terminales de una ronda post-PR. Sólo tipos: lo importan las invariantes del estado sin ciclos.
import type { CorrectionRound, DeclaredFinding } from "./correction-schema.ts";
import type { EnabledLifecycle } from "./lifecycle-state-schema.ts";

/** La declaración del corrector cubre exactamente los hallazgos de la ronda, una vez cada uno, y cada refuted tiene motivo.
 * Ej.: ronda [F1, F2] con [F1 corrected, F2 refuted «ya valida el null»] cubre; sin F2, con F1 dos veces o con F9, no. */
export function declarationMatches(round: CorrectionRound, declared: readonly DeclaredFinding[]): boolean {
 const ids = declared.map(d => d.id);
 return new Set(ids).size === ids.length && ids.length === round.findings.length && round.findings.every(f => ids.includes(f.id))
  && declared.every(d => d.disposition !== "refuted" || !!d.reason?.trim());
}

/** La ronda cerró sin commit: el corrector refutó todos sus hallazgos y no hubo HEAD nuevo. Queda «verified» sobre el
 * mismo sujeto del que partió; no hay nada que publicar. Una verificada normal siempre tiene un HEAD nuevo. */
export const closedWithoutCommit = (round: CorrectionRound): boolean =>
 round.status === "verified" && round.head === round.startHead && round.newSubjectId === round.subjectId;
/** Otra ronda sobre el HEAD en que una ronda cerró sin commit sería el mismo efecto (corrección del mismo sujeto) que ya
 * quedó confirmado: no se abre, y se dice qué hacer en vez de fallar como un efecto incierto. */
export const sameHeadClosed = (round: CorrectionRound | undefined, currentSubject: string | null | undefined): boolean =>
 !!round && closedWithoutCommit(round) && round.subjectId === currentSubject;
export const SAME_HEAD_CLOSED = "La última ronda de corrección cerró sin commit sobre este mismo HEAD: el corrector refutó sus hallazgos. OMI no abre otra ronda sobre el mismo HEAD. Lo que espera a una persona lo decidís vos: el motivo de cada uno está en el comentario «Hallazgos refutados» del PR y en el estado del trabajo. Para seguir a mano (corregirlo o mergear vos), salí con /omi-work stop.";
/** Algo de lo que refutó la última ronda espera a una persona sobre el mismo HEAD en que cerró sin commit. Es el único
 * estado en que ni /omi-work fix (SAME_HEAD_CLOSED) ni /omi-work review (relee el mismo HEAD) destraban Land. */
export function heldOnClosedHead(s: Pick<EnabledLifecycle, "corrections" | "currentSubject" | "ledger">): boolean {
 const round = s.corrections?.at(-1);
 return !!round && sameHeadClosed(round, s.currentSubject) && round.findings.some(ref => s.ledger.find(f => f.id === ref.id)?.dispositions.at(-1)?.status === "human-required");
}
/** Lo que dicen la pausa human-required y Land en ese estado: por qué no hay comando que lo destrabe y la salida real. */
export const SAME_HEAD_HELD = "La última ronda cerró sin commit sobre este HEAD: OMI no abre otra y /omi-work review sólo relee. Decidilo vos: para mergearlo, mergeá en GitHub y corré /omi-work land, que lo registra; para corregirlo a mano, salí con /omi-work stop.";
/** La ronda ya no espera nada: publicada, fallida o cerrada sin commit. */
export const roundSettled = (round: CorrectionRound): boolean => round.status === "pushed" || round.status === "failed" || closedWithoutCommit(round);
