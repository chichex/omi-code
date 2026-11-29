// Un Land o un Ready que quedó sin cerrar: se lee el PR y se cierra. Nunca mergea ni marca ready; el retry pide su sí otra vez.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reconcileLandOperation, reconcileReadyOperation } from "../harness/land-reconcile.ts";
import { releaseAbandonedActivities } from "../harness/lifecycle-activity-release.ts";
import { claimedWait, unclaimedWait } from "../harness/lifecycle-unclaimed.ts";
import type { EnabledLifecycle } from "../harness/lifecycle-state.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { enabledWork } from "./development-lifecycle.ts";

type Operation = EnabledLifecycle["operations"][number];
/** `pull`: la lectura del PR que Land ya hizo. merged: el merge quedó confirmado (Land hecho). failed: el efecto no ocurrió, Land sigue y pide el sí de nuevo. */
export async function reconcileLandOrReady(session: DevelopmentSession, ctx: ExtensionContext, op: Operation, pull: unknown): Promise<"merged" | "ready" | "failed"> {
	const { s } = enabledWork(session, ctx), claimed = op.kind === "land" ? op.landRequest : op.readyRequest;
	const wait = (claimed ? claimedWait : unclaimedWait)(s, op, session.owner, Date.parse(session.now())); if (wait) throw new Error(wait);
	const box: { outcome: "merged" | "ready" | "failed" } = { outcome: "failed" };
	await session.update(ctx, saved => {
		if (saved.lifecycle.status !== "enabled" || saved.lifecycle.operations.find(o => o.id === op.id)?.status === "confirmed") throw new Error("La operación ya se cerró en otra sesión; mirá /omi-work status.");
		const observed = claimed ? pull : undefined;
		const result = op.kind === "land" ? reconcileLandOperation(saved, op.id, observed, session.now()) : reconcileReadyOperation(saved, op.id, observed, session.now());
		if (result.status === "uncertain") throw new Error(result.reason);
		box.outcome = result.status === "failed" ? "failed" : result.status === "merged" ? "merged" : "ready";
		return result.state.lifecycle.status === "enabled" ? { ...result.state, lifecycle: releaseAbandonedActivities(result.state.lifecycle, session.owner) } : result.state;
	});
	const outcome = box.outcome, what = op.kind === "land" ? "merge" : "paso a listo";
	if (outcome === "merged") ctx.ui.notify(`Merge confirmado por lectura del PR/SHA: no se repitió. Integrado, todavía no entregado: /omi-work ship.\n${session.status()}`, "info");
	else if (outcome === "ready") ctx.ui.notify(`El PR ya salió de draft: ${what} confirmado por lectura, sin repetirlo.`, "info");
	else ctx.ui.notify(`El ${what} ${op.id} no ocurrió: quedó cerrado como fallido. Se vuelve a pedir tu sí; la decisión anterior no se reusa.`, "info");
	return outcome;
}
