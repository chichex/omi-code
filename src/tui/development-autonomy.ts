// Lo que OMI decide sola por Foundations (#115): queda en el estado, se avisa en la TUI y, con el PR draft abierto,
// se anota en un comentario del PR. Anotar no es un efecto que autorice nada: si GitHub falla, queda pendiente y se avisa.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { autonomyNotice, itemizedDetail, markAutonomyNoted, recordAutonomy, type AutonomyInput } from "../harness/autonomy.ts";
import { autonomyComment } from "../harness/autonomy-markdown.ts";
import { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import { issueRepository, type Workflow, type WorkflowV2 } from "../harness/model.ts";
import { decidesAlone, type ProcessRules } from "../harness/process-rules.ts";
import { isApproved } from "../harness/state.ts";
import type { DevelopmentSession } from "./development-session.ts";

/** ¿Rige decidir sola en la etapa del trabajo? Con decidir_tras_receta, sólo con la receta vigente aprobada. */
export const decidesNow = (rules: ProcessRules, state: Workflow): boolean => decidesAlone(rules, isApproved(state));
/** La regla que hizo decidir, para el motivo que lee el agente. decidir conserva el texto de siempre. */
export const decideRule = (rules: ProcessRules): string => rules.dudas === "decidir_tras_receta" ? "Dudas = preguntar hasta aprobar la receta y decidir después, y la receta ya está aprobada" : "Dudas = decidir solo";
const ASK_DECIDED = (rules: ProcessRules) => `No se preguntó: Foundations tiene ${decideRule(rules)}. Elegí la opción recomendada de cada pregunta, seguí con el flujo y dejá el motivo en la respuesta; OMI ya anotó la duda para el PR.`;
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
/** Las preguntas de omi_ask con su recomendada (la primera opción), una por ítem: el comentario del PR las lista. Antes
 * iban en una línea unidas por « · ». El input todavía no se validó. Ej.: «- ¿Toco la config? (recomendada: No tocarla)». */
function askedQuestions(input: Record<string, unknown>): string {
	const questions: unknown[] = Array.isArray(input.questions) ? input.questions : [];
	const lines = questions.flatMap((q) => {
		if (!q || typeof q !== "object" || !("question" in q) || typeof q.question !== "string") return [];
		const first: unknown = "options" in q && Array.isArray(q.options) ? q.options[0] : undefined;
		const label = first && typeof first === "object" && "label" in first && typeof first.label === "string" ? ` (recomendada: ${first.label})` : "";
		return [plain(`${q.question}${label}`)].filter(Boolean);
	});
	return lines.length ? itemizedDetail("El agente quiso preguntar con omi_ask.", lines.length === 1 ? "La pregunta:" : "Las preguntas:", lines) : "omi_ask sin preguntas legibles";
}
/** omi_ask con Dudas en decidir no frena a esperar a la persona: se rechaza con el motivo y la duda se anota con el freno
 * existente `pause` (el agente quería parar a preguntar), sin sumar frenos al esquema persistido. Fuera de un trabajo
 * activo, o con preguntar, devuelve undefined y omi_ask sigue igual. Ej.: con decidir_tras_receta y la receta aprobada,
 * «¿Toco la configuración compartida?» se rechaza y el PR anota la recomendada. */
export async function decideAsk(session: DevelopmentSession, ctx: ExtensionContext, input: Record<string, unknown>): Promise<{ block: true; reason: string } | undefined> {
	const state = session.state;
	if (!state || session.lockedReason || state.status !== "active") return undefined;
	// Sin poder leer las reglas rige lo de siempre: preguntar.
	const rules = await session.foundations.rules(ctx, state).catch(() => undefined);
	if (!rules || !decidesNow(rules, state)) return undefined;
	// Anotar no autoriza nada: si falla, el rechazo vale igual y se avisa.
	try { await decideAlone(session, ctx, { brake: "pause", rule: "dudas", choice: "no preguntar con omi_ask: seguir con la opción recomendada", detail: askedQuestions(input) }); }
	catch { ctx.ui.notify("No se pudo anotar la duda que OMI decidió sola; omi_ask se rechazó igual.", "warning"); }
	return { block: true, reason: ASK_DECIDED(rules) };
}

const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
// El marcador identifica la decisión: antes de comentar se busca en el PR, así el mismo comentario no se escribe dos
// veces. autonomyComment (autonomy-markdown.ts) lo pone en la primera línea; se reexporta para quien ya lo importaba de acá.
const MARKER = /^<!-- omi-development:autonomy id=(autonomy:\d+) -->/;
export { autonomyComment };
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
			const body = autonomyComment(entry);
			const result = await runner.run("gh", ["api", "--hostname", "github.com", "--method", "POST", `repos/${repo}/issues/${pr.number}/comments`, "--input", "-"],
				{ cwd: state.checkout.root, input: JSON.stringify({ body }), env: GH_ENV, signal: session.lifecycle.signal }).catch(() => undefined);
			if (result?.code !== 0) { failed(); return; }
		}
		await session.update(ctx, (current) => markAutonomyNoted(current, entry.id));
	}
}
