// La base del PR que GitHub informa (`pull.base.sha`) para un sujeto del lifecycle. GitHub la fija al abrir el PR y con
// cada push al PR; no la mueve cuando main avanza. El sujeto guarda la que vio al nacer (`baseSha`) y nunca se reescribe:
// el estado durable no reescribe sujetos. Si el HEAD del sujeto llegó con un push de OMI y GitHub informó otra base al
// confirmarlo, el recibo de ese push la guarda: es la observada, no una supuesta. Review, ready y Land esperan esa.
// Ej.: adoptado con base X; otro PR entra a main (A); el push de la corrección → GitHub informa A → se espera A.
import type { EnabledLifecycle } from "./lifecycle-state-schema.ts";

type Subject = EnabledLifecycle["subjects"][number];
const SHA = "[a-f0-9]{40}(?:[a-f0-9]{24})?";
/** El recibo de un push confirmado al PR. Con la misma base, el de siempre: un estado sin main movido queda igual.
 * Ej.: pushReceiptId(42, "d…", "a…", "a…") → «pull:42:d…»; con otra base, «pull:42:d…:base:9…». */
export function pushReceiptId(pr: number, head: string, observedBase: string, subjectBase: string): string {
 return observedBase === subjectBase ? `pull:${pr}:${head}` : `pull:${pr}:${head}:base:${observedBase}`;
}
/** La base que GitHub tiene que informar para el PR de este sujeto: la del push de OMI que lo trajo, si cambió; si no, la
 * del sujeto. Sólo cuenta un push confirmado con éxito, reclamado para ese mismo HEAD, con el recibo de ese PR y HEAD. */
export function prBaseSha(s: Pick<EnabledLifecycle, "operations">, subject: Subject): string {
 const receipt = new RegExp(`^pull:${subject.number}:${subject.headSha}:base:(${SHA})$`);
 for (const op of s.operations) {
  if (op.kind !== "push" || op.subjectId !== subject.id || op.status !== "confirmed" || op.receipt.outcome !== "succeeded" || op.pushRequest?.head !== subject.headSha) continue;
  const base = receipt.exec(op.receipt.externalId)?.[1];
  if (base) return base;
 }
 return subject.baseSha;
}
