// Anota en el PR lo que el corrector refutó en una ronda post-PR. Anotar no autoriza nada: si GitHub falla, cada
// disposición con su motivo se ve en /omi-progress, se avisa y Land lo vuelve a intentar antes de mergear. Mismo patrón que
// el comentario de cada Review (development-review-comment.ts): busca el marcador de la cuenta de `gh` antes de comentar,
// así no duplica.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REFUTED_MARKER, refutedNote } from "../harness/refuted-note.ts";
import { markedByOmi, postComment, type CommentSession } from "./development-pr-comment.ts";
import type { DevelopmentSession } from "./development-session.ts";

type Session = Pick<DevelopmentSession, "current" | "offline"> & CommentSession;
/** Dónde se vuelve a intentar una nota que no llegó, para el aviso. Al cerrar la ronda, Land; en Land, el próximo land. */
export const REFUTED_NOTE_RETRY = "Land lo vuelve a intentar antes de mergear.";
export const LAND_REFUTED_RETRY = "Land sigue sin la nota; si esta vez no mergea, el próximo /omi-work land la vuelve a intentar.";

/** Publica la nota de la ronda `operationId` (sin él, la de cada ronda que refutó algo) si todavía no está. Sólo cuenta la
 * que publicó la cuenta de `gh` (markedByOmi); sin poder leer el PR no comenta, para no duplicar. Nunca lanza: sin GitHub,
 * avisa y sigue. Ej.: «No se pudo anotar en el PR #42 lo que refutó el corrector (GitHub no confirmó el comentario). El
 * motivo de cada uno está en /omi-progress. Land lo vuelve a intentar antes de mergear.» */
export async function noteRefutedFindings(session: Session, ctx: ExtensionContext, options: { operationId?: string; retry: string }): Promise<void> {
	let number: number | undefined;
	const failed = (why: string): void => ctx.ui.notify(`No se pudo anotar en el PR${number === undefined ? "" : ` #${number}`} lo que refutó el corrector (${why}). El motivo de cada uno está en /omi-progress. ${options.retry}`, "warning");
	try {
		const state = session.current(ctx);
		if (state.version !== 2 || state.lifecycle.status !== "enabled" || session.offline) return;
		const s = state.lifecycle, ids = options.operationId ? [options.operationId] : (s.corrections ?? []).map(r => r.operationId);
		const notes = ids.flatMap(id => { const note = refutedNote(s, id); return note ? [{ id, ...note }] : []; });
		const first = notes[0]; if (!first) return;
		number = first.number;
		const noted = await markedByOmi(session, state.checkout.root, s.root.repo, first.number, REFUTED_MARKER);
		if (!noted) { failed("GitHub no dejó leer la cuenta o los comentarios del PR"); return; }
		for (const note of notes) {
			if (noted.has(note.id)) continue;
			if (!(await postComment(session, state.checkout.root, s.root.repo, note.number, note.body))) { failed("GitHub no confirmó el comentario"); return; }
		}
	} catch (error) { failed(error instanceof Error ? error.message : "error inesperado"); }
}
