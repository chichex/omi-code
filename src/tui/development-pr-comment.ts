// Lo que comparten los comentarios de OMI en el PR (cada Review, lo que decidió sola, lo refutado): leer los marcadores
// de su cuenta y publicar con plazo. Anotar no autoriza nada: un fallo o un plazo vencido se avisan y la cadena sigue.
import { Type } from "typebox";
import { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import type { DevelopmentSession } from "./development-session.ts";

/** Plazo de cada POST de un comentario, el mismo de cada lectura de GitHub. Sin él, un `gh api` colgado trababa la cadena
 * (también Land, que reintenta el de la Review) hasta cerrar la sesión. Vencido es un fallo más: si el POST sí había
 * salido, el marcador evita el duplicado en el próximo intento. Los tests lo acortan con DevelopmentDeps.commentTimeoutMs. */
export const COMMENT_POST_TIMEOUT_MS = 15_000;
const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
// Sólo el cuerpo y el autor: un comentario largo de otra persona (una review) no invalida la lectura.
const CommentSchema = Type.Object({ id: Type.Integer({ minimum: 1 }), body: Type.String(), user: Type.Optional(Type.Union([Type.Null(), Type.Object({ login: Type.String() })])) });
export type CommentSession = Pick<DevelopmentSession, "githubRunner" | "runner" | "lifecycle"> & Partial<Pick<DevelopmentSession, "commentTimeoutMs">>;

/** Los ids que `marker` captura en los comentarios del PR que publicó la cuenta de `gh` (la de OMI): los ids son
 * predecibles y cualquiera que comente podría copiar el marcador antes para tapar la nota. Ej.: «autonomy:3» de mallory
 * no cuenta; el de la cuenta de OMI, sí. undefined: GitHub no dejó leer la cuenta o los comentarios. */
export async function markedByOmi(session: CommentSession, cwd: string, repo: string, number: number, marker: RegExp): Promise<ReadonlySet<string> | undefined> {
	try {
		const client = new GitHubReadClient({ repo, cwd, ...(session.githubRunner ? { runner: session.githubRunner } : {}) });
		const login = (await client.login(session.lifecycle.signal)).toLowerCase();
		const comments = await client.collection(`repos/${repo}/issues/${number}/comments`, CommentSchema, session.lifecycle.signal);
		return new Set(comments.flatMap((comment) => comment.user?.login.toLowerCase() === login ? marker.exec(comment.body)?.[1] ?? [] : []));
	} catch { return undefined; }
}
/** Publica `body` en el PR. true sólo si GitHub lo confirmó; un error o el plazo vencido dan false. Nunca lanza. */
export async function postComment(session: CommentSession, cwd: string, repo: string, number: number, body: string): Promise<boolean> {
	const signal = AbortSignal.any([session.lifecycle.signal, AbortSignal.timeout(session.commentTimeoutMs ?? COMMENT_POST_TIMEOUT_MS)]);
	const result = await (session.githubRunner ?? session.runner).run("gh", ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/issues/${number}/comments`, "--input", "-"],
		{ cwd, input: JSON.stringify({ body }), env: GH_ENV, signal }).catch(() => undefined);
	return result?.code === 0;
}
