// Qué operación quedó sin cerrar y qué comando la reconcilia. Un solo mapa para el selector, la pausa, /omi-work resume y el diálogo.
import type { EnabledLifecycle, LifecycleState, OperationKind } from "./lifecycle-state-schema.ts";
export type UnsettledStage = "review" | "fix" | "land" | "ship";
const STAGE_OF = { review: "review", push: "fix", correction: "fix", land: "land", ready: "land", ship: "ship", publish: "ship", deploy: "ship", promote: "ship", rollback: "ship", "fix-forward": "ship", "fix-forward-push": "ship" } satisfies Record<OperationKind, UnsettledStage>;
const COMMAND_OF = { review: "/omi-work review", fix: "/omi-work fix", land: "/omi-work land", ship: "/omi-work ship" } satisfies Record<UnsettledStage, string>;
export const stageOfOperation = (kind: OperationKind): UnsettledStage => STAGE_OF[kind];
type Operation = EnabledLifecycle["operations"][number];
/** La primera operación sin cerrar. La corrección que está codificando (pending, de la ronda activa) es el turno del modelo, no algo incierto. */
export function unsettledOperation(s: EnabledLifecycle): Operation | undefined {
 const round = s.corrections?.at(-1), coding = round?.status === "coding" || round?.status === "planned";
 return s.operations.find(op => op.status !== "confirmed" && !(coding && op.id === round.operationId && op.kind === "correction" && op.status === "pending"));
}
/** Lo que la persona tiene que hacer para cerrar lo que quedó abierto. null si no hay nada. */
export function unsettledHint(state: LifecycleState | undefined): string | null {
 if (state?.status !== "enabled") return null;
 const op = unsettledOperation(state);
 if (op) return `Hay una operación sin cerrar (${op.kind} ${op.id}): corré ${COMMAND_OF[stageOfOperation(op.kind)]}; relee el estado remoto y la cierra sin repetir el efecto.`;
 if (state.segments.some(x => x.mode !== "closed")) return "Hay una actividad abierta de una sesión que ya no está: se cierra sola al correr /omi-work review, fix o land, sin cobrar tiempo.";
 return null;
}
