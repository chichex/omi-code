// Rojos aceptados por OMI al rendirse (#115): con las vueltas agotadas y Al rendirse = seguir, los D y gates en rojo de un
// contenido dejan de frenar Verificar. Quedan en el estado y en el PR; sólo el host los registra, nunca el modelo.
import type { Evidence, Workflow, WorkflowV2 } from "./model.ts";

export function failureAccepted(state: Workflow, evidence: Evidence): boolean {
 return state.version === 2 && (state.acceptedFailures ?? []).some(a => a.fingerprint === evidence.fingerprint && a.commands.includes(evidence.command));
}
export function acceptFailures(state: WorkflowV2, reds: Evidence[], event: { fingerprint: string; reason: string }, at: string): void {
 if (!reds.length) throw new Error("Harness: no hay D ni gates en rojo sobre este contenido");
 const commands = [...new Set(reds.map(e => e.command))].slice(0, 100);
 state.acceptedFailures = [...(state.acceptedFailures ?? []).filter(a => a.fingerprint !== event.fingerprint), { fingerprint: event.fingerprint, commands, reason: event.reason.slice(0, 2000), at }].slice(-10);
}
