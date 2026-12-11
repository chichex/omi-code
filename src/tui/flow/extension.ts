// OMI Flow (#133): `/omi-flow` corre el flujo inline, en la sesión actual. Nada arranca solo: el chat es libre y el agente
// no tiene una tool para empezar un flujo. Mientras corre, un panel tapa el editor (#145): Esc lo pausa y c deja una
// indicación para el flujo. Con el flujo pausado, el chat trabaja sobre su worktree hasta /omi-flow stop.
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { Io } from "../../cli/io.ts";
import { assertSameRepo, parseFlowRequest } from "../../flow/request.ts";
import type { FlowRequest } from "../../flow/request.ts";
import { isDraft, issueTag, keyOf, readFlowState, removeFlowDraft, type FlowState } from "../../flow/state.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { shorten } from "../../flow/words.ts";
import { ASK_TOOL } from "../questions/tool.ts";
import { FlowBusy } from "./busy.ts";
import { chatRequest } from "./chat.ts";
import { begin, drive, resume } from "./driver.ts";
import { flowSection, nudge, statusText, FLOW_MESSAGE } from "./prompts.ts";
import { FlowSession, type FlowDeps } from "./session.ts";
import { registerFlowTools } from "./tools.ts";
import { registerWorkspaceTools, type FlowWorkspaceLink } from "./workspace.ts";

export const FLOW_USAGE = "Uso: /omi-flow #N o el link del issue (lo toma) · /omi-flow <pedido> (crea el issue al terminar disambiguation) · /omi-flow (retoma el pausado; sin uno, toma el chat de la sesión como pedido) · /omi-flow status · /omi-flow stop";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface FlowExtensionDeps extends FlowDeps { link: FlowWorkspaceLink; offline: boolean }

/** Anota lo que escribió la persona para el flujo. Devuelve por qué no se pudo, si no se pudo. */
async function record(session: FlowSession, text: string, delivered: boolean): Promise<string | undefined> {
	const state = session.state;
	if (!state) return "la sesión ya no tiene el flujo";
	try {
		await session.save((s) => {
			// Una que le llega al Implementador en plena corrección es de esa ronda: si la corrección se retoma, se le vuelve a dar.
			const fixing = delivered && s.step === "pr" ? s.rounds?.findLast((round) => round.stage === "fixing")?.number : undefined;
			s.indications.push({ at: session.now(), step: state.step, text: text.slice(0, 8000), delivered, ...(fixing ? { round: fixing } : {}) });
		});
		return undefined;
	}
	catch (error) { return message(error); }
}

/** Una indicación que no llegó como mensaje del chat: va al step siguiente y, antes del PR, a su cuerpo. */
async function noted(session: FlowSession, ctx: ExtensionContext, text: string): Promise<void> {
	const state = session.state;
	if (!state) return;
	const failed = await record(session, text, false);
	const running = state.status === "running";
	const doing = running && session.doing ? ` OMI sigue con lo suyo: ${terminalSafe(session.doing)}.` : "";
	// Con el PR ya abierto, el cuerpo no cambia por esto: la indicación queda en el estado del flujo y le llega al Implementador si corrige.
	const where = state.pr ? "queda en el estado del flujo" : running ? "le llega al próximo step y va en el cuerpo del PR" : "le llega al step cuando retomes el flujo con /omi-flow, y va en el cuerpo del PR";
	ctx.ui.notify(failed ? `No se pudo anotar tu indicación (${failed}): escribila de nuevo cuando el flujo te pregunte o con /omi-flow pausado.` : `Anotado para el flujo ${issueTag(state.issue.number)}: ${where}.${doing}`, failed ? "warning" : "info");
}

/** c en el panel: la persona escribe una indicación. Con el Implementador en su turno le llega ahí mismo; si no, se anota. */
async function comment(session: FlowSession, ctx: ExtensionContext): Promise<void> {
	const asked = session.state;
	if (asked?.status !== "running") return;
	const text = (await session.withoutPanel(ctx, () => ctx.ui.input("Tu indicación para el flujo", "Ej.: usá zod")))?.trim();
	if (!text) return;
	// El flujo siguió mientras la persona escribía: si terminó o se soltó, el texto no se descarta sin decirlo.
	const state = session.state;
	// Por identidad del flujo: un pedido sin issue que se promueve mientras la persona escribe cambia de número, pero es el mismo flujo.
	if (!state || state.id !== asked.id || state.status === "done") {
		ctx.ui.notify(`Mientras escribías, el flujo ${issueTag(asked.issue.number)} terminó o salió de esta sesión: no anoté «${terminalSafe(text)}».`, "warning");
		return;
	}
	if (!session.implementing || ctx.isIdle()) { await noted(session, ctx, text); return; }
	// Se manda antes de anotarla: si el turno cerrara durante el guardado, el mensaje arrancaría un turno de chat en paralelo
	// con el step siguiente. Lo anotado es para el cuerpo del PR, así que un fallo al anotar no la frena.
	await session.pi.sendUserMessage(`Indicación de la persona para el flujo: ${text}`, { deliverAs: "steer" });
	await record(session, text, true);
	ctx.ui.notify(`Le pasé tu indicación al Implementador del flujo ${issueTag(state.issue.number)}.`, "info");
}

/** Un pedido sin issue que la sesión suelta no tiene con qué retomarse (`#N`): su estado provisorio se descarta. `state` es el vigente (la pausa pudo esperar a que otro guardado
 * creara el issue). Devuelve lo que se le dice a la persona. */
async function dropDraft(state: FlowState): Promise<string> {
	await removeFlowDraft(state.commonDir, state.id);
	const created = state.intake?.created;
	return created ? `El issue #${created.number} (${created.url}) ya se había creado: /omi-flow #${created.number} lo toma desde el issue.` : "El pedido todavía no tenía issue: lo descarté y no creé nada.";
}

/** El chat como pedido: lo arma OMI con lo que hablaron la persona y el modelo y va entero a un issue de GitHub, así que antes de arrancar se confirma, con el título y el
 * tamaño. Sin pantalla no hay dónde confirmarlo: no arranca. */
async function confirmChat(ctx: ExtensionContext, request: Extract<FlowRequest, { text: string }>): Promise<boolean> {
	if (!ctx.hasUI) throw new Error("Tomar el chat como pedido necesita que lo confirmes y esta sesión no tiene pantalla: escribí el pedido con /omi-flow <pedido>.");
	const title = shorten(terminalSafe(request.title ?? ""), 80);
	const choice = await ctx.ui.select(`Pedido del chat · ${title}\n${request.text.length} caracteres de la conversación de esta sesión, que van a un issue de GitHub\n¿Lo tomo como pedido del flujo?`, ["Sí", "No"]);
	return choice === "Sí";
}

/** Esc en el panel: el flujo queda pausado en el worktree («Pausado con Esc»: nadie vio la pregunta del step que sigue, así que
 * retomarlo la hace) y corta al Implementador si tiene el turno. El panel se baja enseguida. Si la pausa no se puede guardar, la sesión suelta el flujo como con /omi-flow stop: si no, el
 * panel volvería a tapar el editor y no habría cómo escribir /omi-flow stop. Si el flujo terminó justo mientras se pausaba,
 * se cierra como al terminar: la sesión no queda atada a un flujo terminado. */
async function pauseNow(session: FlowSession, ctx: ExtensionContext): Promise<void> {
	const state = session.state;
	if (state?.status !== "running") return;
	await session.withoutPanel(ctx, async () => {
		if (session.implementing && !ctx.isIdle()) ctx.abort();
		try { await session.pause(ctx, "Pausado con Esc"); }
		catch (error) {
			const latest = session.state ?? state;
			await session.unbind(ctx);
			const then = isDraft(latest) ? await dropDraft(latest) : `/omi-flow #${latest.issue.number} lo retoma.`;
			throw new Error(`No se pudo guardar la pausa del flujo ${issueTag(latest.issue.number)}: ${message(error)}. La sesión lo soltó y volvió al repo principal, como con /omi-flow stop; ${then}`);
		}
	});
	// Un guardado de OMI que ya estaba en curso pudo terminar el flujo, antes o después de la pausa: se espera a que OMI suelte
	// lo suyo para verlo.
	await session.driving;
	const after = session.state;
	if (after?.id === state.id && after.status === "done") await resume(session, ctx, after);
}

function registerCommand(pi: ExtensionAPI, session: FlowSession, deps: FlowExtensionDeps): void {
	const handler = async (input: string, ctx: ExtensionContext) => {
		const args = input.trim(), state = session.state;
		if (args === "status") { ctx.ui.notify(state ? statusText(state) : `Esta sesión no tiene un flujo.\n${FLOW_USAGE}`, "info"); return; }
		if (args === "stop") {
			if (!state) { ctx.ui.notify("Esta sesión no tiene un flujo.", "info"); return; }
			if (session.implementing && !ctx.isIdle()) ctx.abort();
			// La sesión vuelve al repo principal aunque no se pueda guardar la pausa: el motivo se avisa.
			let latest = state;
			try { if (state.status === "running") await session.pause(ctx, "Pausado con /omi-flow stop"); }
			finally { latest = session.state ?? state; await session.unbind(ctx); }
			// Sin issue no hay con qué retomarlo (`#N`): el pedido provisorio se descarta. Se decide con el estado vigente, no con el de antes de pausar: mientras se
			// pausaba pudo crearse el issue (y hasta pasar a su archivo).
			if (isDraft(latest)) { ctx.ui.notify(`La sesión volvió al repo principal. ${await dropDraft(latest)}`, "info"); return; }
			ctx.ui.notify(`La sesión volvió al repo principal. El flujo #${latest.issue.number} queda pausado con su worktree: /omi-flow #${latest.issue.number} lo retoma.`, "info");
			return;
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Esperá a que termine el turno antes de mover el flujo.");
		if (state?.status === "running") { ctx.ui.notify(`El flujo ${issueTag(state.issue.number)} ya está corriendo.\n${statusText(state)}`, "info"); return; }
		// El link de un issue vale como #N (#145); el de un PR falla sin crear nada.
		const request = parseFlowRequest(args);
		if (state && request) assertSameRepo(request, state.repo);
		if (state && (!request || ("issue" in request && !isDraft(state) && request.issue === state.issue.number))) { await resume(session, ctx, await readFlowState(state.commonDir, keyOf(state)) ?? state); return; }
		if (state) throw new Error(`Esta sesión ya tiene el flujo ${issueTag(state.issue.number)}. Seguilo con /omi-flow, o salí con /omi-flow stop antes de empezar otro.`);
		if (deps.offline) throw new Error("OMI Flow necesita GitHub: quitá --offline o PI_OFFLINE.");
		if (!ctx.isProjectTrusted()) throw new Error("OMI Flow necesita un proyecto de confianza.");
		// Sin texto y sin un flujo pausado, el pedido es la conversación de esta sesión, si la persona lo confirma.
		const chat = request ? undefined : chatRequest(ctx);
		if (chat && !await confirmChat(ctx, chat)) { ctx.ui.notify("No arranqué nada: el chat no se tomó como pedido.", "info"); return; }
		await begin(session, ctx, request ?? chat!);
	};
	pi.registerCommand("omi-flow", {
		description: "OMI Flow: /omi-flow #N (o el link del issue) lo toma, /omi-flow <pedido> lo crea, /omi-flow retoma, status y stop",
		handler: async (input, ctx) => { try { await handler(input, ctx); } catch (error) { ctx.ui.notify(message(error), "error"); } },
	});
}

function registerTurns(pi: ExtensionAPI, session: FlowSession): void {
	// El Implementador corta sin cerrar el step: un empujón; la segunda vez, el flujo se pausa en agent_settled.
	pi.on("agent_before_settle", (event) => {
		if (!session.implementing || session.yielded || session.nudged || event.outcome !== "completed" || event.continue || event.context.pendingMessages.length || !session.state) return;
		session.nudged = true;
		return { entries: [...event.entries, { type: "custom_message" as const, customType: FLOW_MESSAGE, content: nudge(session.state), display: true }], continue: true };
	});
	pi.on("agent_settled", async (event, ctx) => {
		// Se pausó con el turno en curso: recién ahora vuelven las tools y el modelo de la persona.
		if (!session.implementing) { await session.unfence(ctx); return; }
		if (session.yielded) {
			await session.leaveImplementer(ctx);
			if (session.state && session.state.status !== "paused") drive(session, ctx);
			return;
		}
		await session.pause(ctx, event.aborted ? "Cortaste al Implementador" : "El Implementador terminó el turno sin cerrar el step: leé su último mensaje");
	});
	pi.on("input", async (event, ctx) => {
		const state = session.state;
		if (!state || state.status !== "running" || event.source === "extension") return;
		// Al Implementador le llega en su turno; lo anotado es para el cuerpo del PR, así que un fallo al anotar no la frena.
		if (session.implementing && event.streamingBehavior) { await record(session, event.text, true); return { action: "transform" as const, text: `Indicación de la persona para el flujo: ${event.text}` }; }
		// Con el panel, el editor no recibe nada; esto queda para los modos sin pantalla y lo que llegue antes de que aparezca.
		if (session.hostBusy || session.driving) { await noted(session, ctx, event.text); return { action: "handled" as const }; }
	});
	pi.on("before_agent_start", (event) => {
		const state = session.state;
		// Sin issue todavía no hay worktree: el chat sigue en el repo principal.
		if (!state || isDraft(state)) return;
		event.systemPromptOptions.cwd = state.worktree;
		event.systemPromptOptions.sections ??= {};
		event.systemPromptOptions.sections.omi_flow = flowSection(state, session.implementing);
	});
	pi.on("tool_call", async (event, ctx) => {
		if (session.fenced && !session.allowed.includes(event.toolName)) return { block: true, reason: `El Implementador de OMI Flow no usa ${event.toolName}: trabajá con ${session.allowed.join(", ")}.` };
		if (!session.implementing && event.toolName.startsWith("omi_flow_")) return { block: true, reason: "Sólo el Implementador de un flujo usa esta tool." };
		// La pregunta del Implementador baja el panel antes de abrirse y lo devuelve al terminar, como las de OMI.
		if (session.implementing && event.toolName === ASK_TOOL) await session.asking(ctx, event.toolCallId);
		return undefined;
	});
	pi.on("tool_execution_end", (event) => { session.answered(event.toolCallId); });
}

export function flowExtension(io: Io, args: readonly string[], deps: FlowExtensionDeps): Exclude<InlineExtension, ExtensionFactory> {
	return { name: "omi-flow", factory: async (pi: ExtensionAPI) => {
		// Pi lee sus rutas al importarse: se importa al cargar la extensión, no con el módulo.
		const cli = (await import("@earendil-works/pi-coding-agent")).parseArgs([...args]);
		await registerWorkspaceTools(pi, deps.link, io.cwd);
		const session = new FlowSession(pi, io, deps.link, cli, deps);
		const fail = (ctx: ExtensionContext) => (error: unknown) => { ctx.ui.notify(message(error), "error"); };
		session.panel = new FlowBusy({
			pause: (ctx) => { void pauseNow(session, ctx).catch(fail(ctx)); },
			comment: (ctx) => { void comment(session, ctx).catch(fail(ctx)); },
		});
		registerFlowTools(pi, session);
		registerCommand(pi, session, deps);
		registerTurns(pi, session);
		pi.on("session_start", async (event, ctx) => { await session.restore(ctx, event.reason === "reload" ? "reload" : "start"); });
		pi.on("session_tree", async (_event, ctx) => { await session.restore(ctx, "tree"); });
		pi.on("session_shutdown", async () => { await session.shutdown(); });
	} };
}
