// Lo que OMI decide sola por Foundations (#115): queda en el estado, se avisa en la TUI y, con el PR draft abierto,
// se anota en un comentario del PR. Anotar no es un efecto que autorice nada: si GitHub falla, queda pendiente y se avisa.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { autonomyLine, autonomyNotice, markAutonomyNoted, recordAutonomy, type AutonomyInput } from "../harness/autonomy.ts";
import { text } from "../harness/markdown.ts";
import { issueRepository } from "../harness/model.ts";
import type { DevelopmentSession } from "./development-session.ts";

const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
/** El marcador identifica la decisión: el mismo comentario no se escribe dos veces desde este estado. */
export const autonomyComment = (id: string, line: string): string => `<!-- omi-development:autonomy id=${id} -->\n**OMI decidió sola** · ${text(line)}`;

/** Registra la decisión y la anota. Antes del PR, el cuerpo del PR draft la muestra al publicarse. */
export async function decideAlone(session: DevelopmentSession, ctx: ExtensionContext, input: AutonomyInput): Promise<void> {
	const saved = await session.update(ctx, (state) => recordAutonomy(state, input, session.now()));
	const entry = saved.autonomy?.findLast((e) => e.brake === input.brake);
	if (entry) ctx.ui.notify(autonomyNotice(entry), "info");
	await notePendingAutonomy(session, ctx);
}
/** Con el PR draft abierto: cada decisión sin anotar va en su comentario, en orden. */
export async function notePendingAutonomy(session: DevelopmentSession, ctx: ExtensionContext): Promise<void> {
	const state = session.current(ctx);
	if (state.version !== 2 || !state.pullRequest || session.offline) return;
	const pr = state.pullRequest, repo = issueRepository(state.source.url, state.source.number).toLowerCase(), runner = session.githubRunner ?? session.runner;
	for (const entry of (state.autonomy ?? []).filter((e) => !e.noted)) {
		const body = autonomyComment(entry.id, autonomyLine(entry));
		const result = await runner.run("gh", ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/issues/${pr.number}/comments`, "--input", "-"],
			{ cwd: state.checkout.root, input: JSON.stringify({ body }), env: GH_ENV, signal: session.lifecycle.signal }).catch(() => undefined);
		if (result?.code !== 0) { ctx.ui.notify(`No se pudo anotar en el PR #${pr.number} lo que decidió OMI; queda en /omi-progress y se vuelve a intentar con la próxima decisión.`, "warning"); return; }
		await session.update(ctx, (current) => markAutonomyNoted(current, entry.id));
	}
}
