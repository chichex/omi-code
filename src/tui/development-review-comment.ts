// Cada Review de OMI (GHA o local) deja un comentario legible en el PR: qué abre ronda y qué queda anotado. Sin él, una
// Review con hallazgos low seguía a Land sin que nadie viera en el PR qué se dejó para después.
// Anotar no es un efecto que autorice nada: si GitHub falla, se avisa y la cadena sigue. Land lo vuelve a intentar antes de
// mergear, y el marcador evita publicarlo dos veces. Mismo patrón que lo que OMI decide sola (development-autonomy.ts).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REVIEW_MARKER, latestReviewOperation, reviewComment } from "../harness/review-comment.ts";
import { markedByOmi, postComment, type CommentSession } from "./development-pr-comment.ts";
import type { DevelopmentSession } from "./development-session.ts";

type Session = Pick<DevelopmentSession, "current" | "offline"> & CommentSession;
/** Qué pasa con el comentario de una Review que no llegó al PR, para el aviso. Van después de un punto: son oraciones.
 * Tras la Review, Land lo reintenta antes de mergear. En Land, sólo si esta vez no mergea: después del merge, nadie. */
export const REVIEW_NOTE_RETRY = "La cadena sigue y Land lo vuelve a intentar antes de mergear.";
export const LAND_NOTE_RETRY = "Land sigue sin él; si esta vez no mergea, el próximo /omi-work land lo vuelve a intentar.";

/** Publica el comentario de la Review `operationId` (por defecto, la última que salió bien en el HEAD actual) si todavía no
 * está. Sólo cuenta el que publicó la cuenta de `gh` (markedByOmi). Nunca lanza: sin poder leer el PR no comenta, para no
 * duplicar, y avisa. Con Review por GitHub no hace nada. `retry`: dónde se vuelve a intentar si falla, para el aviso. */
export async function noteReviewInPr(session: Session, ctx: ExtensionContext, options: { operationId?: string; retry: string }): Promise<void> {
	let failed = (why: string): void => ctx.ui.notify(`No se pudo anotar la Review de OMI en el PR (${why}). ${options.retry}`, "warning");
	try {
		const state = session.current(ctx);
		if (state.version !== 2 || state.lifecycle.status !== "enabled" || session.offline) return;
		const id = options.operationId ?? latestReviewOperation(state.lifecycle), comment = id ? reviewComment(state.lifecycle, id) : null;
		if (!comment) return;
		failed = (why) => ctx.ui.notify(`No se pudo anotar en el PR #${comment.number} la ${comment.title} (${why}). ${options.retry}`, "warning");
		const repo = state.lifecycle.root.repo, commented = await markedByOmi(session, state.checkout.root, repo, comment.number, REVIEW_MARKER);
		if (!commented) { failed("GitHub no dejó leer la cuenta o los comentarios del PR"); return; }
		if (commented.has(comment.id)) return;
		if (!(await postComment(session, state.checkout.root, repo, comment.number, comment.body))) failed("GitHub no confirmó el comentario");
	} catch (error) { failed(error instanceof Error ? error.message : "error inesperado"); }
}
