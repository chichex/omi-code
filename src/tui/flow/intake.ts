// Los steps `disambiguation` y `triage` de OMI Flow (#133, Fase 4). `disambiguation` corre siempre: toma el pedido (el texto de /omi-flow, el issue con sus
// comentarios o el chat), una exploración aislada del repo en la base fijada dice qué toca, otra llamada aislada saca lo que hay que suponer, y OMI pregunta
// sólo lo que está bajo el umbral de `settings.confidence`; lo demás lo decide con la recomendada y lo anota. Al terminar crea el issue (si el pedido no era
// uno) o actualiza su sección de OMI. `triage` decide con otra llamada si hace falta un plan. Las llamadas son aisladas, no turnos del chat: usan
// lens-call.ts, con su plazo y sus reintentos; las preguntas las hace OMI, no el modelo. El estado guarda cada parte apenas la tiene: retomar no repite nada.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FlowConfig, FlowStep } from "../../flow/config.ts";
import { decide, exploreSystem, exploreUser, inferSystem, inferUser, parseExploration, parseInferences, personResolution, type IssueRef } from "../../flow/disambiguation.ts";
import { flowBranch, flowWorktreePath } from "../../flow/git.ts";
import { redact } from "../../flow/findings.ts";
import { bodyTooLong, createIssue, editIssueBody, readIssue } from "../../flow/github.ts";
import { sectionBlock, splitIssueBody, withSection } from "../../flow/issue-section.ts";
import { cutMarked } from "../../flow/lenses.ts";
import { issueRequestComments, markHandled } from "../../flow/people.ts";
import { isDraft, issueTag, type FlowState, type Inference } from "../../flow/state.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { parseTriage, triageSystem, triageText, triageUser } from "../../flow/triage.ts";
import { shorten } from "../../flow/words.ts";
import { EXPLORER_ROW, type ProfileRowDef } from "../../profiles/catalog.ts";
import { resolveSessionProfile, sessionProfileName } from "../../profiles/session.ts";
import { askQuestions, canAsk } from "../questions/ask.ts";
import { FREE_TEXT_LABEL, type QuestionBatch } from "../questions/batch.ts";
import { ASK_NO_SCREEN, CLOSED_ASK, confirm } from "./ask.ts";
import { callModel, rowModel, type Done } from "./lens-call.ts";
import { readKit, type ToolKit } from "./lens-tools.ts";
import type { FlowSession } from "./session.ts";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Una llamada aislada: qué es (para el motivo si no hay resultado), qué muestra el panel, de qué fila de Perfiles sale su modelo (sin fila, el Orquestador) y
 * lo que se le manda. Sin resultado tras los reintentos, tira: el flujo pausa con el motivo y no crea nada. */
export interface Spec<T> { what: string; label: string; detail: string; row?: ProfileRowDef; system: string; user: string; tools?: ToolKit; parse(raw: string): Done<T> }
export async function modelCall<T>(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, spec: Spec<T>): Promise<T> {
	const { profile } = resolveSessionProfile(await session.profiles.readCatalog(), sessionProfileName(ctx));
	const model = rowModel(ctx, profile, spec.row);
	session.working(ctx, spec.label, spec.detail);
	try {
		const result = await callModel(ctx, { model, system: spec.system, user: spec.user, tools: spec.tools, parse: spec.parse }, signal, session.lens);
		if (!result.ok) throw new Error(`La llamada de ${spec.what} no dio resultado: ${result.reason}`);
		return result.value;
	} finally { session.working(ctx, undefined); }
}

/** El issue del pedido para las llamadas: su número y, si el pedido es el issue, su título (puede ser lo único que dice qué se pidió). */
const issueRef = (state: FlowState): IssueRef => ({ number: state.issue.number || undefined, title: state.intake?.source === "issue" ? state.issue.title : undefined, cut: state.issue.cut });

/** Cuántos comentarios del issue guarda el estado, como mucho (los más nuevos), y cuánto de cada uno: lo que pasa se corta con su marca, así lo que ven los steps
 * es lo que quedó guardado y lo que queda afuera se dice. */
const MAX_COMMENTS = 100, COMMENT_STORED = 4_000;
/** El pedido de un issue: su cuerpo sin la sección de OMI y los comentarios de personas con escritura (con la misma regla que en `pr`). Los que se guardan ya cuentan
 * como parte del pedido: la primera ronda de `pr` no los vuelve a leer. */
async function gather(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	const state = session.current(), gh = session.github(ctx, signal);
	const issue = await readIssue(gh, state.mainRoot, state.repo, state.issue.number);
	const all = await issueRequestComments(gh, state.mainRoot, state.repo, issue.number), kept = all.slice(-MAX_COMMENTS), request = splitIssueBody(issue.body).request;
	await session.save((s) => {
		// `cut`: lo que la lectura dejó afuera del cuerpo (pasaba los 200 000 que guarda el estado): el pedido que ven los modelos lo cuenta en su marca de corte.
		s.issue = { number: s.issue.number, title: issue.title, body: request, url: issue.url, ...(issue.cut ? { cut: issue.cut } : {}) };
		s.intake = {
			source: "issue", request, comments: kept.map((comment) => ({ id: comment.id, author: comment.author.slice(0, 100), text: cutMarked(comment.text, COMMENT_STORED, comment.cut) })),
			...(all.length > kept.length ? { omitted: all.length - kept.length } : {}),
		};
		markHandled(s, kept);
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

/** Le pregunta una inferencia a la persona, de a una. Sin pantalla (print o RPC) o con Esc, el flujo pausa y devuelve false; la pregunta se vuelve a hacer al retomar,
 * y retomar con /omi-flow es el sí del arranque, igual que con Esc. */
async function askInference(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, inference: Inference, position: string): Promise<boolean> {
	if (!canAsk(ctx)) {
		await session.pause(ctx, `disambiguation ${ASK_NO_SCREEN}: «${inference.text}» (opciones: ${inference.options.map((option) => option.label).join(" · ")}). Retomá el flujo con /omi-flow desde la TUI.`);
		return false;
	}
	const batch = batchOf(inference, session.config().confidence, position);
	const result = await session.withoutPanel(ctx, () => askQuestions(ctx, batch, { signal }), true);
	signal.throwIfAborted();
	// Lo que escribe la persona se guarda con los secretos tapados: de acá le llega a los modelos de los steps que siguen.
	const resolution = result.status === "answered" && result.answers[0] ? personResolution(inference, result.answers[0]) : undefined;
	if (!resolution) { await session.pause(ctx, CLOSED_ASK); return false; }
	await session.save((s) => { const item = s.intake?.inferences?.find((one) => one.id === inference.id); if (item) item.resolution = resolution; });
	return true;
}

/** Reescribe la sección de OMI del issue sobre el cuerpo que tiene ahora, leído tal cual (sin controles sacados): lo de afuera no se toca. Antes de escribir vuelve a leer: si
 * alguien editó el issue mientras tanto, arma la sección de nuevo sobre su cuerpo y no lo pisa (queda una ventana mínima entre esa lectura y la escritura: GitHub no deja
 * escribir condicionado a la versión). Devuelve el cuerpo escrito. No mide el cuerpo contra un tope supuesto (GitHub aceptó uno de 72 361 caracteres): se intenta y, si GitHub lo rechaza
 * por largo, lo ve quien llama (`bodyTooLong`). */
export async function writeSection(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, block: string): Promise<string> {
	const state = session.current(), gh = session.github(ctx, signal), number = state.issue.number;
	for (let attempt = 1; ; attempt++) {
		const issue = await readIssue(gh, state.mainRoot, state.repo, number, { raw: true }), body = withSection(issue.body, block);
		if (body === issue.body) return body;
		if ((await readIssue(gh, state.mainRoot, state.repo, number, { raw: true })).body === issue.body) { await editIssueBody(gh, state.mainRoot, state.repo, number, body); return body; }
		if (attempt >= 3) throw new Error(`El issue #${number} sigue cambiando mientras OMI escribe su sección: no lo pisé. /omi-flow lo reintenta.`);
	}
}

/** `writeSection` de `disambiguation` y `triage`: si GitHub rechaza el cuerpo por largo, el flujo pausa con lo que dijo GitHub (sin controles de terminal y con los secretos tapados: va a la pausa y al estado).
 * Nada se da por publicado: `/omi-flow` lo reintenta. */
async function writeIntakeSection(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, block: string): Promise<void> {
	try { await writeSection(session, ctx, signal, block); }
	catch (error) {
		if (!bodyTooLong(error)) throw error;
		throw new Error(`GitHub rechazó la sección de OMI del issue #${session.current().issue.number} por largo: ${shorten(redact(terminalSafe(message(error))), 400)}. OMI no mide el cuerpo contra un tope: lo intentó y GitHub dijo que no. Acortá el issue y /omi-flow lo reintenta.`, { cause: error });
	}
}

/** Al terminar: crea el issue con el pedido arriba, tal cual, y la sección de OMI (si el pedido no era un issue) o actualiza su sección (si lo era). Lo de arriba no
 * se toca. El número del issue creado se guarda en el estado provisorio apenas GitHub lo confirma: si falla algo después (leerlo, guardar el flujo), `/omi-flow` sigue
 * con ese issue y no crea otro. */
async function publish(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	const state = session.current(), gh = session.github(ctx, signal), block = sectionBlock(state);
	if (!isDraft(state)) {
		await writeIntakeSection(session, ctx, signal, block);
		// `intake.request` sigue siendo el pedido que vieron las llamadas: si alguien lo editó mientras tanto, la próxima revisión que lea comentarios (una ronda de `plan` o la primera de `pr`) lo cuenta como un comentario suyo.
		await session.save((s) => { if (s.intake) s.intake.published = true; });
		ctx.ui.notify(`Flujo ${issueTag(state.issue.number)} · actualicé la sección de OMI del issue.`, "info");
		return;
	}
	const intake = state.intake;
	if (!intake) throw new Error("disambiguation necesita el pedido que toma el flujo");
	let created = intake.created;
	if (!created) {
		const made = created = await createIssue(gh, state.mainRoot, state.repo, { title: state.issue.title, body: withSection(intake.request, block) });
		try { await session.save((s) => { if (s.intake) s.intake.created = made; }); }
		catch (error) { throw new Error(`Se creó el issue ${issueTag(made.number)} (${made.url}) pero no se pudo guardar el flujo: ${message(error)}\n/omi-flow stop suelta este pedido y /omi-flow #${made.number} toma el issue.`, { cause: error }); }
	}
	const { number, url } = created;
	try {
		const issue = await readIssue(gh, state.mainRoot, state.repo, number);
		await session.promote((s) => {
			// El pedido que guarda el estado es el que escribió la persona, no lo que GitHub devuelve: el issue lo lleva byte a byte.
			s.issue = { number, title: issue.title, body: intake.request, url: issue.url };
			s.worktree = flowWorktreePath(s.mainRoot, number); s.branch = flowBranch(number, issue.title);
			if (s.intake) { delete s.intake.created; s.intake.published = true; }
		});
	} catch (error) {
		if (signal.aborted) throw error;
		throw new Error(`Se creó el issue ${issueTag(number)} (${url}) pero no se pudo terminar de guardar el flujo: ${message(error)}\n/omi-flow lo retoma con ese issue y no crea otro.`, { cause: error });
	}
	ctx.ui.notify(`Flujo ${issueTag(number)} · issue creado: ${url}`, "info");
}

/** `disambiguation`. true: el step terminó (el issue está creado o actualizado); false: el flujo quedó pausado. */
export async function disambiguation(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<boolean> {
	if (!session.current().intake) await gather(session, ctx, signal);
	const first = session.current();
	if (first.intake?.published) return true;
	if (first.intake?.exploration === undefined) {
		const exploration = await modelCall(session, ctx, signal, {
			what: "exploración", label: "explorando el repo", detail: "exploro el repo en la base fijada para ver qué partes toca el pedido.", row: EXPLORER_ROW,
			system: exploreSystem(), user: exploreUser(first.intake!, issueRef(first)), tools: readKit({ runner: session.runner, worktree: first.mainRoot, commit: first.base.commit }), parse: parseExploration,
		});
		await session.save((s) => { if (s.intake) s.intake.exploration = exploration; });
	}
	const explored = session.current();
	if (!explored.intake?.inferences) {
		const found = await modelCall(session, ctx, signal, {
			what: "inferencias", label: "sacando lo que hay que suponer del pedido", detail: "saco lo que hay que suponer para hacer el pedido.",
			system: inferSystem(), user: inferUser(explored.intake!, explored.intake!.exploration ?? "", issueRef(explored)),
			parse: (raw) => { const reply = parseInferences(raw); return reply.ok ? { ok: true, value: reply.inferences } : reply; },
		});
		// Las que el pedido ya responde (su cita está en lo que vieron las llamadas) quedan resueltas sin preguntar; el resto, por umbral. Se guardan antes de preguntar: retomar no vuelve a inferir ni a cotejar contra un issue editado.
		const decided = decide(found, session.config(explored).confidence, explored.intake!, issueRef(explored));
		await session.save((s) => { if (s.intake) s.intake.inferences = decided; });
		const decisions = (by: "request" | "omi") => decided.filter((inference) => inference.resolution?.by === by);
		const listed = (items: Inference[]) => items.map((inference) => `${inference.text} → ${inference.resolution?.choice}`).join("; ");
		const count = (items: Inference[]) => items.length === 1 ? "una inferencia" : `${items.length} inferencias`;
		const request = decisions("request"), own = decisions("omi");
		const said = [...request.length ? [`el pedido ya decidía ${count(request)}: ${listed(request)}`] : [], ...own.length ? [`OMI decidió ${count(own)} con la recomendada: ${listed(own)}`] : []];
		if (said.length) ctx.ui.notify(`Flujo ${issueTag(explored.issue.number)} · ${said.join(". ")}.`, "info");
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
			system: triageSystem(), user: triageUser(intake, issueRef(first)), parse: (raw) => { const reply = parseTriage(raw); return reply.ok ? { ok: true, value: { plan: reply.plan, reason: reply.reason } } : reply; },
		});
		await session.save((s) => { s.triage = decided; });
	}
	if (!session.current().triage?.published) {
		await writeIntakeSection(session, ctx, signal, sectionBlock(session.current()));
		await session.save((s) => { if (s.triage) s.triage.published = true; });
	}
	const result = session.current().triage!, text = triageText(result);
	ctx.ui.notify(`Flujo ${issueTag(first.issue.number)} · ${text}`, "info");
	// La pregunta es por el resultado: el sí del arranque no la contesta. Retomar desde ella, sí.
	if (step.settings.auto || session.current().approved === "triage" || (requested && seen)) return true;
	return confirm(session, ctx, "triage", `${text}\n¿Sigo ${result.plan ? "con plan" : "sin plan"}?`, {}, signal);
}
