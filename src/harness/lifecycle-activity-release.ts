// Una actividad abierta por un proceso que murió (se cerró la TUI en medio de una operación) bloquea todo efecto nuevo.
// Cuando su operación ya se cerró (por lectura del estado remoto), nadie más va a cerrarla: se cierra sin cobrar tiempo que nadie midió.
import { validateLifecycleState } from "./lifecycle-invariants.ts";
import type { EnabledLifecycle } from "./lifecycle-state-schema.ts";
const PREFIX = "operation:";
/** Cierra los segmentos `operation:<id>` de otra sesión cuya operación ya está confirmada. Los de la propia sesión los cierra su operación. */
export function releaseAbandonedActivities(original: EnabledLifecycle, owner: string): EnabledLifecycle {
 const abandoned = (segment: EnabledLifecycle["segments"][number]) => segment.mode !== "closed" && segment.owner !== owner && segment.id.startsWith(PREFIX)
  && original.operations.find(op => op.id === segment.id.slice(PREFIX.length))?.status === "confirmed";
 if (!original.segments.some(abandoned)) return original;
 const next = structuredClone(original);
 for (const segment of next.segments) if (abandoned(segment)) segment.mode = "closed";
 const checked = validateLifecycleState(next); if (checked.status !== "enabled") throw new Error("lifecycle deshabilitado"); return checked;
}
