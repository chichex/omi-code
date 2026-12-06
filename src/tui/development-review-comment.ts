// Cada Review de OMI (GHA o local) deja un comentario legible en el PR: qué abre ronda y qué queda anotado. Sin él, una
// Review con hallazgos low seguía a Land sin que nadie viera en el PR qué se dejó para después.
// Anotar no es un efecto que autorice nada: si GitHub falla, se avisa y la cadena sigue. Land lo vuelve a intentar antes de
// mergear, y el marcador evita publicarlo dos veces. Mismo patrón que lo que OMI decide sola (development-autonomy.ts).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import { REVIEW_MARKER, latestReviewOperation, reviewComment } from "../harness/review-comment.ts";
import type { DevelopmentSession } from "./development-session.ts";

const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
// Sólo el cuerpo y el autor: un comentario largo de otra persona no invalida la lectura.
const CommentSchema = Type.Object({ id: Type.Integer({ minimum: 1 }), body: Type.String(), user: Type.Optional(Type.Union([Type.Null(), Type.Object({ login: Type.String() })])) });
type Session = Pick<DevelopmentSession, "current" | "offline" | "githubRunner" | "runner" | "lifecycle">;
/** Dónde se reintenta el comentario de una Review que no llegó al PR, para el aviso tras la Review. */
export const REVIEW_NOTE_RETRY = "Land lo vuelve a intentar antes de mergear.";

/** Las Reviews que ya tienen su comentario en el PR. Sólo cuenta el que publicó la cuenta de `gh` (la de OMI): el id es
 * predecible y otra persona podría copiar el marcador antes para tapar la nota. undefined: GitHub no dejó leer. */
async function reviewsInPr(session: Session, cwd: string, repo: string, number: number): Promise<ReadonlySet<string> | undefined> {
	try {
		const client = new GitHubReadClient({ repo, cwd, ...(session.githubRunner ? { runner: session.githubRunner } : {}) });
		const login = (await client.login(session.lifecycle.signal)).toLowerCase();
		const comments = await client.collection(`repos/${repo}/issues/${number}/comments`, CommentSchema, session.lifecycle.signal);
		return new Set(comments.flatMap((comment) => comment.user?.login.toLowerCase() === login ? REVIEW_MARKER.exec(comment.body)?.[1] ?? [] : []));
	} catch { return undefined; }
}
/** Publica el comentario de la Review `operationId` (por defecto, la última que salió bien en el HEAD actual) si todavía no
 * está. Nunca lanza: sin poder leer el PR no comenta, para no duplicar, y avisa. Con Review por GitHub no hace nada.
 * `retry`: dónde se vuelve a intentar si falla, para el aviso. */
export async function noteReviewInPr(session: Session, ctx: ExtensionContext, options: { operationId?: string; retry: string }): Promise<void> {
	let failed = (why: string): void => ctx.ui.notify(`No se pudo anotar la Review de OMI en el PR (${why}). ${options.retry}`, "warning");
	try {
		const state = session.current(ctx);
		if (state.version !== 2 || state.lifecycle.status !== "enabled" || session.offline) return;
		const id = options.operationId ?? latestReviewOperation(state.lifecycle), comment = id ? reviewComment(state.lifecycle, id) : null;
		if (!comment) return;
		failed = (why) => ctx.ui.notify(`No se pudo anotar en el PR #${comment.number} la ${comment.title} (${why}). La cadena sigue; ${options.retry}`, "warning");
		const repo = state.lifecycle.root.repo, commented = await reviewsInPr(session, state.checkout.root, repo, comment.number);
		if (!commented) { failed("GitHub no dejó leer la cuenta o los comentarios del PR"); return; }
		if (commented.has(comment.id)) return;
		const result = await (session.githubRunner ?? session.runner).run("gh", ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/issues/${comment.number}/comments`, "--input", "-"],
			{ cwd: state.checkout.root, input: JSON.stringify({ body: comment.body }), env: GH_ENV, signal: session.lifecycle.signal }).catch(() => undefined);
		if (result?.code !== 0) failed("GitHub no confirmó el comentario");
	} catch (error) { failed(error instanceof Error ? error.message : "error inesperado"); }
}
