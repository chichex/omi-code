// Anota en el PR lo que el corrector refutó en una ronda post-PR. Anotar no autoriza nada: si GitHub falla, cada
// disposición con su motivo sigue en el estado del trabajo y se avisa. Mismo patrón que el comentario de cada Review
// (development-review-comment.ts): busca el marcador de la cuenta de `gh` antes de comentar, así no duplica.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import { REFUTED_MARKER, refutedNote } from "../harness/refuted-note.ts";
import type { DevelopmentSession } from "./development-session.ts";

const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
// Sólo el cuerpo y el autor: un comentario largo de otra persona no invalida la lectura.
const CommentSchema = Type.Object({ id: Type.Integer({ minimum: 1 }), body: Type.String(), user: Type.Optional(Type.Union([Type.Null(), Type.Object({ login: Type.String() })])) });
type Session = Pick<DevelopmentSession, "current" | "offline" | "githubRunner" | "runner" | "lifecycle">;

/** ¿Ya está la nota de esta ronda? Sólo cuenta la que publicó la cuenta de `gh` (la de OMI): cualquiera que comente
 * podría copiar el marcador para taparla. undefined: GitHub no dejó leer, y entonces no se comenta, para no duplicar. */
async function noted(session: Session, cwd: string, repo: string, number: number, operationId: string): Promise<boolean | undefined> {
	try {
		const client = new GitHubReadClient({ repo, cwd, ...(session.githubRunner ? { runner: session.githubRunner } : {}) });
		const login = (await client.login(session.lifecycle.signal)).toLowerCase();
		const comments = await client.collection(`repos/${repo}/issues/${number}/comments`, CommentSchema, session.lifecycle.signal);
		return comments.some((c) => c.user?.login.toLowerCase() === login && REFUTED_MARKER.exec(c.body)?.[1] === operationId);
	} catch { return undefined; }
}
/** Publica la nota de la ronda `operationId` si refutó algo y todavía no está. Nunca lanza: sin GitHub, avisa y sigue. */
export async function noteRefutedFindings(session: Session, ctx: ExtensionContext, operationId: string): Promise<void> {
	let failed = (why: string): void => ctx.ui.notify(`No se pudo anotar en el PR lo que refutó el corrector (${why}). Cada hallazgo queda con su motivo en el estado del trabajo.`, "warning");
	try {
		const state = session.current(ctx);
		if (state.version !== 2 || state.lifecycle.status !== "enabled" || session.offline) return;
		const note = refutedNote(state.lifecycle, operationId);
		if (!note) return;
		failed = (why) => ctx.ui.notify(`No se pudo anotar en el PR #${note.number} lo que refutó el corrector (${why}). Cada hallazgo queda con su motivo en el estado del trabajo.`, "warning");
		const repo = state.lifecycle.root.repo, already = await noted(session, state.checkout.root, repo, note.number, operationId);
		if (already === undefined) { failed("GitHub no dejó leer la cuenta o los comentarios del PR"); return; }
		if (already) return;
		const result = await (session.githubRunner ?? session.runner).run("gh", ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/issues/${note.number}/comments`, "--input", "-"],
			{ cwd: state.checkout.root, input: JSON.stringify({ body: note.body }), env: GH_ENV, signal: session.lifecycle.signal }).catch(() => undefined);
		if (result?.code !== 0) failed("GitHub no confirmó el comentario");
	} catch (error) { failed(error instanceof Error ? error.message : "error inesperado"); }
}
