// Los steps `disambiguation` y `triage` de OMI Flow (#133, Fase 4). `disambiguation` corre siempre: toma el pedido (el texto de /omi-flow, el issue con sus
// comentarios o el chat), una exploración aislada del repo en la base fijada dice qué toca, otra llamada aislada saca lo que hay que suponer, y OMI pregunta
// sólo lo que está bajo el umbral de `settings.confidence`; lo demás lo decide con la recomendada y lo anota. Al terminar crea el issue (si el pedido no era
// uno) o actualiza su sección de OMI. `triage` decide con otra llamada si hace falta un plan. Las llamadas son aisladas, no turnos del chat: usan
// lens-call.ts, con su plazo y sus reintentos; las preguntas las hace OMI, no el modelo. El estado guarda cada parte apenas la tiene: retomar no repite nada.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FlowConfig, FlowStep } from "../../flow/config.ts";
import { decide, exploreSystem, exploreUser, inferSystem, inferUser, parseExploration, parseInferences } from "../../flow/disambiguation.ts";
import { flowBranch, flowWorktreePath } from "../../flow/git.ts";
import { createIssue, editIssueBody, readIssue } from "../../flow/github.ts";
import { sectionBlock, splitIssueBody, withSection } from "../../flow/issue-section.ts";
import { issueRequestComments, markHandled } from "../../flow/people.ts";
import { isDraft, issueTag, type Inference } from "../../flow/state.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { parseTriage, triageSystem, triageText, triageUser } from "../../flow/triage.ts";
import { EXPLORER_ROW, type ProfileRowDef } from "../../profiles/catalog.ts";
import { resolveSessionProfile, sessionProfileName } from "../../profiles/session.ts";
import { askQuestions, canAsk } from "../questions/ask.ts";
import { FREE_TEXT_LABEL, type QuestionBatch } from "../questions/batch.ts";
import { CLOSED_ASK, confirm } from "./ask.ts";
import { callModel, rowModel, type Done } from "./lens-call.ts";
import { readKit, type ToolKit } from "./lens-tools.ts";
import type { FlowSession } from "./session.ts";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Una llamada aislada: qué es (para el motivo si no hay resultado), qué muestra el panel, de qué fila de Perfiles sale su modelo (sin fila, el Orquestador) y
 * lo que se le manda. Sin resultado tras los reintentos, tira: el flujo pausa con el motivo y no crea nada. */
interface Spec<T> { what: string; label: string; detail: string; row?: ProfileRowDef; system: string; user: string; tools?: ToolKit; parse(raw: string): Done<T> }
async function modelCall<T>(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, spec: Spec<T>): Promise<T> {
	const { profile } = resolveSessionProfile(await session.profiles.readCatalog(), sessionProfileName(ctx));
	const model = rowModel(ctx, profile, spec.row);
	session.working(ctx, spec.label, spec.detail);
	try {
		const result = await callModel(ctx, { model, system: spec.system, user: spec.user, tools: spec.tools, parse: spec.parse }, signal, session.lens);
		if (!result.ok) throw new Error(`La llamada de ${spec.what} no dio resultado: ${result.reason}`);
		return result.value;
	} finally { session.working(ctx, undefined); }
}

/** El pedido de un issue: su cuerpo sin la sección de OMI y los comentarios de personas con escritura (con la misma regla que en `pr`). Esos comentarios ya cuentan
 * como parte del pedido: la primera ronda de `pr` no los vuelve a leer. */
async function gather(session: FlowSession, signal: AbortSignal): Promise<void> {
	const state = session.current(), gh = { runner: session.runner, signal };
	const issue = await readIssue(gh, state.mainRoot, state.repo, state.issue.number);
	const comments = await issueRequestComments(gh, state.mainRoot, state.repo, issue.number), request = splitIssueBody(issue.body).request;
	await session.save((s) => {
		s.issue = { ...s.issue, title: issue.title, body: request, url: issue.url };
		s.intake = { source: "issue", request, comments: comments.slice(0, 100).map((comment) => ({ id: comment.id, author: comment.author.slice(0, 100), text: comment.text.slice(0, 20000) })) };
		markHandled(s, comments);
	});
}

/** La pregunta de una inferencia, con sus opciones (la recomendada primero) y «Escribir otra respuesta», como `omi_ask`. */
function batchOf(inference: Inference, confidence: FlowConfig["confidence"], position: string): QuestionBatch {
	const options = inference.options.filter((option) => option.label !== FREE_TEXT_LABEL);
	const kind = inference.kind === "what" ? "qué" : "cómo";
	return { title: `OMI Flow · pregunta ${position}`, questions: [{
		id: "q1", header: inference.kind === "what" ? "Qué" : "Cómo", question: inference.text,
		detail: `OMI no está seguro de esto (confianza ${inference.confidence} %, el umbral de «${kind}» es ${confidence[inference.kind]} %). Esc pausa el flujo.`,
		options: options.length ? options : [{ label: "Seguir con lo recomendado", description: "" }], multiSelect: false, recommended: true, freeText: { multiline: true },
	}] };
}

/** Le pregunta una inferencia a la persona, de a una. Sin pantalla (print o RPC) o con Esc, el flujo pausa y devuelve false; la pregunta se vuelve a hacer al retomar. */
async function askInference(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, inference: Inference, position: string): Promise<boolean> {
	if (!canAsk(ctx)) {
		await session.pause(ctx, `disambiguation tiene una pregunta para vos y esta sesión no tiene pantalla para hacerla: «${inference.text}» (opciones: ${inference.options.map((option) => option.label).join(" · ")}). Retomá el flujo con /omi-flow desde la TUI.`);
		return false;
	}
	const batch = batchOf(inference, session.config().confidence, position);
	const result = await session.withoutPanel(ctx, () => askQuestions(ctx, batch, { signal }), true);
	signal.throwIfAborted();
	const answer = result.status === "answered" ? result.answers[0] : undefined, choice = answer?.text?.trim() || answer?.options[0];
	if (!choice) { await session.pause(ctx, CLOSED_ASK); return false; }
	await session.save((s) => { const item = s.intake?.inferences?.find((one) => one.id === inference.id); if (item) item.resolution = { by: "person", choice: choice.slice(0, 4000) }; });
	return true;
}

/** Reescribe la sección de OMI del issue sobre el cuerpo que tiene ahora, leído tal cual (sin controles sacados): lo de afuera no se toca. Devuelve el cuerpo nuevo. */
async function writeSection(session: FlowSession, signal: AbortSignal, block: string): Promise<string> {
	const state = session.current(), gh = { runner: session.runner, signal };
	const issue = await readIssue(gh, state.mainRoot, state.repo, state.issue.number, true), body = withSection(issue.body, block);
	if (body !== issue.body) await editIssueBody(gh, state.mainRoot, state.repo, issue.number, body);
	return body;
}

/** Al terminar: crea el issue con el pedido arriba, tal cual, y la sección de OMI (si el pedido no era un issue) o actualiza su sección (si lo era). Lo de
 * arriba no se toca. Después de crearlo el estado provisorio pasa a `<N>.json`; si eso falla, el motivo dice qué issue quedó creado. */
async function publish(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	const state = session.current(), gh = { runner: session.runner, signal }, block = sectionBlock(state);
	if (!isDraft(state)) {
		const body = await writeSection(session, signal, block);
		// Como lo lee el resto (sin controles): es lo que compara la primera ronda de `pr` para ver si alguien editó el pedido.
		await session.save((s) => { if (s.intake) { s.intake.request = terminalSafe(splitIssueBody(body).request); s.intake.published = true; } });
		ctx.ui.notify(`Flujo ${issueTag(state.issue.number)} · actualicé la sección de OMI del issue.`, "info");
		return;
	}
	const created = await createIssue(gh, state.mainRoot, state.repo, { title: state.issue.title, body: withSection(state.intake?.request ?? state.issue.body, block) });
	const request = splitIssueBody(created.body).request;
	try {
		await session.promote((s) => {
			s.issue = { number: created.number, title: created.title, body: request, url: created.url };
			s.worktree = flowWorktreePath(s.mainRoot, created.number); s.branch = flowBranch(created.number, created.title);
			if (s.intake) { s.intake.request = request; s.intake.published = true; }
		});
	} catch (error) {
		throw new Error(`Se creó el issue ${issueTag(created.number)} (${created.url}) pero no se pudo guardar el flujo: ${message(error)}\n/omi-flow #${created.number} lo toma desde el issue.`, { cause: error });
	}
	ctx.ui.notify(`Flujo ${issueTag(created.number)} · issue creado: ${created.url}`, "info");
}

/** `disambiguation`. true: el step terminó (el issue está creado o actualizado); false: el flujo quedó pausado. */
export async function disambiguation(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<boolean> {
	if (!session.current().intake) await gather(session, signal);
	const first = session.current(), number = first.issue.number || undefined;
	if (first.intake?.published) return true;
	if (first.intake?.exploration === undefined) {
		const exploration = await modelCall(session, ctx, signal, {
			what: "exploración", label: "explorando el repo", detail: "exploro el repo en la base fijada para ver qué partes toca el pedido.", row: EXPLORER_ROW,
			system: exploreSystem(), user: exploreUser(first.intake!, number), tools: readKit({ runner: session.runner, worktree: first.mainRoot, commit: first.base.commit }), parse: parseExploration,
		});
		await session.save((s) => { if (s.intake) s.intake.exploration = exploration; });
	}
	const explored = session.current();
	if (!explored.intake?.inferences) {
		const found = await modelCall(session, ctx, signal, {
			what: "inferencias", label: "sacando lo que hay que suponer del pedido", detail: "saco lo que hay que suponer para hacer el pedido.",
			system: inferSystem(), user: inferUser(explored.intake!, explored.intake!.exploration ?? "", number),
			parse: (raw) => { const reply = parseInferences(raw); return reply.ok ? { ok: true, value: reply.inferences } : reply; },
		});
		const decided = decide(found, session.config(explored).confidence);
		await session.save((s) => { if (s.intake) s.intake.inferences = decided; });
		const own = decided.filter((inference) => inference.resolution);
		if (own.length) ctx.ui.notify(`Flujo ${issueTag(explored.issue.number)} · OMI decidió ${own.length === 1 ? "una inferencia" : `${own.length} inferencias`} con la recomendada: ${own.map((inference) => `${inference.text} → ${inference.resolution?.choice}`).join("; ")}.`, "info");
	}
	for (;;) {
		signal.throwIfAborted();
		const all = session.current().intake?.inferences ?? [], next = all.find((inference) => !inference.resolution);
		if (!next) break;
		const asked = all.filter((inference) => inference.resolution?.by === "person").length;
		if (!await askInference(session, ctx, signal, next, `${asked + 1} de ${asked + all.filter((inference) => !inference.resolution).length}`)) return false;
	}
	await publish(session, ctx, signal);
	return true;
}

/** `triage`: decide con el Orquestador si hace falta un plan, lo guarda y lo escribe en la sección de OMI del issue. Con `auto: false` muestra el resultado y
 * pregunta si sigue: «No» pausa. `requested`: el /omi-flow que retoma salió de esa pregunta, así que ya es el sí. true: el step terminó; false: pausado. */
export async function triage(session: FlowSession, ctx: ExtensionContext, step: FlowStep, signal: AbortSignal, requested: boolean): Promise<boolean> {
	const first = session.current(), intake = first.intake;
	if (!intake) throw new Error("triage necesita el pedido que toma disambiguation");
	const seen = first.triage !== undefined;
	if (!first.triage) {
		const decided = await modelCall(session, ctx, signal, {
			what: "triage", label: "decidiendo si hace falta un plan", detail: "decido si el pedido necesita un plan.",
			system: triageSystem(), user: triageUser(intake, first.issue.number), parse: (raw) => { const reply = parseTriage(raw); return reply.ok ? { ok: true, value: { plan: reply.plan, reason: reply.reason } } : reply; },
		});
		await session.save((s) => { s.triage = decided; });
	}
	if (!session.current().triage?.published) {
		await writeSection(session, signal, sectionBlock(session.current()));
		await session.save((s) => { if (s.triage) s.triage.published = true; });
	}
	const result = session.current().triage!, text = triageText(result);
	ctx.ui.notify(`Flujo ${issueTag(first.issue.number)} · ${text}`, "info");
	// La pregunta es por el resultado: el sí del arranque no la contesta. Retomar desde ella, sí.
	if (step.settings.auto || session.current().approved === "triage" || (requested && seen)) return true;
	return confirm(session, ctx, "triage", `${text}\n¿Sigo ${result.plan ? "con plan" : "sin plan"}?`, {}, signal);
}
