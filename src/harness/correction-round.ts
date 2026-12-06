// Estados terminales de una ronda post-PR. Sólo tipos: lo importan las invariantes del estado sin ciclos.
import type { CorrectionRound, DeclaredFinding } from "./correction-schema.ts";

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
/** La ronda ya no espera nada: publicada, fallida o cerrada sin commit. */
export const roundSettled = (round: CorrectionRound): boolean => round.status === "pushed" || round.status === "failed" || closedWithoutCommit(round);
