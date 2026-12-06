// Anota en el PR lo que el corrector refutó en una ronda post-PR. Anotar no autoriza nada: si GitHub falla, la disposición
// con su motivo sigue en el ledger del trabajo y se avisa. Mismo patrón que notePendingAutonomy: busca el marcador de la
// cuenta de `gh` antes de comentar, así no duplica.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import { issueRepository } from "../harness/model.ts";
import { REFUTED_MARKER, refutedNote } from "../harness/refuted-note.ts";
import type { DevelopmentSession } from "./development-session.ts";

const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
// Sólo el cuerpo y el autor: un comentario largo de otra persona no invalida la lectura.
const CommentSchema = Type.Object({ id: Type.Integer({ minimum: 1 }), body: Type.String(), user: Type.Optional(Type.Union([Type.Null(), Type.Object({ login: Type.String() })])) });

/** Publica la nota de la ronda si refutó algo y todavía no está. Nunca falla: sin GitHub, avisa y sigue. Sólo cuenta la
 * nota de la cuenta de `gh` (la de OMI): cualquiera que comente podría copiar el marcador para taparla. */
export async function noteRefutedFindings(session: DevelopmentSession, ctx: ExtensionContext, operationId: string): Promise<void> {
	const state = session.current(ctx);
	if (state.version !== 2 || !state.pullRequest || session.offline) return;
	const body = refutedNote(state, operationId);
	if (!body) return;
	const pr = state.pullRequest.number, repo = issueRepository(state.source.url, state.source.number).toLowerCase(), signal = session.lifecycle.signal;
	try {
		const client = new GitHubReadClient({ repo, cwd: state.checkout.root, ...(session.githubRunner ? { runner: session.githubRunner } : {}) });
		const login = (await client.login(signal)).toLowerCase();
		const comments = await client.collection(`repos/${repo}/issues/${pr}/comments`, CommentSchema, signal);
		if (comments.some((c) => c.user?.login.toLowerCase() === login && REFUTED_MARKER.exec(c.body)?.[1] === operationId)) return;
		const result = await (session.githubRunner ?? session.runner).run("gh", ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/issues/${pr}/comments`, "--input", "-"],
			{ cwd: state.checkout.root, input: JSON.stringify({ body }), env: GH_ENV, signal });
		if (result.code === 0) return;
	} catch { /* Se avisa abajo. */ }
	ctx.ui.notify(`No se pudo anotar en el PR #${pr} lo que refutó el corrector; cada hallazgo queda con su motivo en el estado del trabajo.`, "warning");
}
