// Lo que OMI decide sola por Foundations (#115): queda en el estado, se avisa en la TUI y, con el PR draft abierto,
// se anota en un comentario del PR. Anotar no es un efecto que autorice nada: si GitHub falla, queda pendiente y se avisa.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { autonomyLine, autonomyNotice, markAutonomyNoted, recordAutonomy, type AutonomyInput } from "../harness/autonomy.ts";
import { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import { text } from "../harness/markdown.ts";
import { issueRepository, type WorkflowV2 } from "../harness/model.ts";
import type { DevelopmentSession } from "./development-session.ts";

const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
const MARKER = /^<!-- omi-development:autonomy id=(autonomy:\d+) -->/;
/** El marcador identifica la decisión: antes de comentar se busca en el PR, así el mismo comentario no se escribe dos veces. */
export const autonomyComment = (id: string, line: string): string => `<!-- omi-development:autonomy id=${id} -->\n**OMI decidió sola** · ${text(line)}`;
// Sólo el cuerpo y el autor: un comentario largo de otra persona (una review) no invalida la lectura.
const CommentSchema = Type.Object({ id: Type.Integer({ minimum: 1 }), body: Type.String(), user: Type.Optional(Type.Union([Type.Null(), Type.Object({ login: Type.String() })])) });

/** Registra la decisión y la anota. Antes del PR, el cuerpo del PR draft la muestra al publicarse. */
export async function decideAlone(session: DevelopmentSession, ctx: ExtensionContext, input: AutonomyInput): Promise<void> {
	const saved = await session.update(ctx, (state) => recordAutonomy(state, input, session.now()));
	const entry = saved.autonomy?.findLast((e) => e.brake === input.brake);
	if (entry) ctx.ui.notify(autonomyNotice(entry), "info");
	await notePendingAutonomy(session, ctx);
}
/** Las decisiones que ya tienen su comentario en el PR, por el marcador. Sólo cuenta el que publicó la cuenta de `gh`
 * (la de OMI): los ids son predecibles y cualquiera que comente podría copiarlo antes para tapar la nota.
 * Ej.: «autonomy:3» de mallory no cuenta; el de la cuenta de OMI, sí. undefined: GitHub no dejó leer el PR o la cuenta. */
async function commentedInPr(session: DevelopmentSession, state: WorkflowV2, repo: string, number: number): Promise<ReadonlySet<string> | undefined> {
	try {
		const client = new GitHubReadClient({ repo, cwd: state.checkout.root, ...(session.githubRunner ? { runner: session.githubRunner } : {}) });
		const login = (await client.login(session.lifecycle.signal)).toLowerCase();
		const comments = await client.collection(`repos/${repo}/issues/${number}/comments`, CommentSchema, session.lifecycle.signal);
		return new Set(comments.flatMap((comment) => comment.user?.login.toLowerCase() === login ? MARKER.exec(comment.body)?.[1] ?? [] : []));
	} catch { return undefined; }
}
/** Con el PR draft abierto: cada decisión sin anotar va en su comentario, en orden. Si su comentario ya está (el POST
 * salió y anotarla en el estado falló), sólo se anota: no se repite. Sin poder leer el PR no comenta, para no duplicar. */
export async function notePendingAutonomy(session: DevelopmentSession, ctx: ExtensionContext): Promise<void> {
	const state = session.current(ctx);
	if (state.version !== 2 || !state.pullRequest || session.offline) return;
	const pending = (state.autonomy ?? []).filter((e) => !e.noted);
	if (!pending.length) return;
	const pr = state.pullRequest, repo = issueRepository(state.source.url, state.source.number).toLowerCase(), runner = session.githubRunner ?? session.runner;
	const failed = () => ctx.ui.notify(`No se pudo anotar en el PR #${pr.number} lo que decidió OMI; queda en /omi-progress y se vuelve a intentar con la próxima decisión.`, "warning");
	const commented = await commentedInPr(session, state, repo, pr.number);
	if (!commented) { failed(); return; }
	for (const entry of pending) {
		if (!commented.has(entry.id)) {
			const body = autonomyComment(entry.id, autonomyLine(entry));
			const result = await runner.run("gh", ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/issues/${pr.number}/comments`, "--input", "-"],
				{ cwd: state.checkout.root, input: JSON.stringify({ body }), env: GH_ENV, signal: session.lifecycle.signal }).catch(() => undefined);
			if (result?.code !== 0) { failed(); return; }
		}
		await session.update(ctx, (current) => markAutonomyNoted(current, entry.id));
	}
}
