// Anota en el PR lo que el corrector refutó en una ronda post-PR. Anotar no autoriza nada: si GitHub falla, cada
// disposición con su motivo sigue en el estado del trabajo y se avisa. Mismo patrón que el comentario de cada Review
// (development-review-comment.ts): busca el marcador de la cuenta de `gh` antes de comentar, así no duplica.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REFUTED_MARKER, refutedNote } from "../harness/refuted-note.ts";
import { markedByOmi, postComment, type CommentSession } from "./development-pr-comment.ts";
import type { DevelopmentSession } from "./development-session.ts";

type Session = Pick<DevelopmentSession, "current" | "offline"> & CommentSession;

/** Publica la nota de la ronda `operationId` si refutó algo y todavía no está. Sólo cuenta la que publicó la cuenta de `gh`
 * (markedByOmi); sin poder leer el PR no comenta, para no duplicar. Nunca lanza: sin GitHub, avisa y sigue. */
export async function noteRefutedFindings(session: Session, ctx: ExtensionContext, operationId: string): Promise<void> {
	let failed = (why: string): void => ctx.ui.notify(`No se pudo anotar en el PR lo que refutó el corrector (${why}). Cada hallazgo queda con su motivo en el estado del trabajo.`, "warning");
	try {
		const state = session.current(ctx);
		if (state.version !== 2 || state.lifecycle.status !== "enabled" || session.offline) return;
		const note = refutedNote(state.lifecycle, operationId);
		if (!note) return;
		failed = (why) => ctx.ui.notify(`No se pudo anotar en el PR #${note.number} lo que refutó el corrector (${why}). Cada hallazgo queda con su motivo en el estado del trabajo.`, "warning");
		const repo = state.lifecycle.root.repo, noted = await markedByOmi(session, state.checkout.root, repo, note.number, REFUTED_MARKER);
		if (!noted) { failed("GitHub no dejó leer la cuenta o los comentarios del PR"); return; }
		if (noted.has(operationId)) return;
		if (!(await postComment(session, state.checkout.root, repo, note.number, note.body))) failed("GitHub no confirmó el comentario");
	} catch (error) { failed(error instanceof Error ? error.message : "error inesperado"); }
}
