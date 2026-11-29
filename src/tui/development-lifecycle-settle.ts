// Una actividad que abrió un proceso muerto, con su operación ya cerrada, bloquea todo efecto nuevo y nadie más la cierra.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { releaseAbandonedActivities } from "../harness/lifecycle-activity-release.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { enabledWork } from "./development-lifecycle.ts";
export async function settleAbandonedActivities(session: DevelopmentSession, ctx: ExtensionContext): Promise<void> {
	const { s } = enabledWork(session, ctx);
	if (releaseAbandonedActivities(s, session.owner) === s) return;
	await session.update(ctx, saved => saved.lifecycle.status === "enabled" ? { ...saved, lifecycle: releaseAbandonedActivities(saved.lifecycle, session.owner) } : saved);
	ctx.ui.notify("Se cerró la actividad de una sesión que ya no está: su operación ya estaba cerrada. No se cobró tiempo.", "info");
}
