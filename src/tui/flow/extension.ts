// OMI Flow (#133): `/omi-flow` corre el flujo inline, en la sesión actual. Nada arranca solo: el chat es libre y el agente
// no tiene una tool para empezar un flujo. Mientras corre, lo que escribe la persona es una indicación para el flujo; con el
// flujo pausado, el chat trabaja sobre su worktree hasta /omi-flow stop.
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { Io } from "../../cli/io.ts";
import { readFlowState } from "../../flow/state.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { begin, drive, resume } from "./driver.ts";
import { flowSection, IMPLEMENTER_TOOLS, nudge, statusText, FLOW_MESSAGE } from "./prompts.ts";
import { FlowSession, type FlowDeps } from "./session.ts";
import { registerFlowTools } from "./tools.ts";
import { registerWorkspaceTools, type FlowWorkspaceLink } from "./workspace.ts";

export const FLOW_USAGE = "Uso: /omi-flow #N (toma el issue) · /omi-flow <pedido> (crea el issue) · /omi-flow (retoma el pausado) · /omi-flow status · /omi-flow stop";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface FlowExtensionDeps extends FlowDeps { link: FlowWorkspaceLink; offline: boolean }

/** Anota lo que escribió la persona para el flujo. Devuelve por qué no se pudo, si no se pudo. */
async function record(session: FlowSession, text: string, delivered: boolean): Promise<string | undefined> {
	const state = session.state;
	if (!state) return "la sesión ya no tiene el flujo";
	try { await session.save((s) => { s.indications.push({ at: session.now(), step: state.step, text: text.slice(0, 8000), delivered }); }); return undefined; }
	catch (error) { return message(error); }
}

function registerCommand(pi: ExtensionAPI, session: FlowSession, deps: FlowExtensionDeps): void {
	const handler = async (input: string, ctx: ExtensionContext) => {
		const args = input.trim(), state = session.state;
		if (args === "status") { ctx.ui.notify(state ? statusText(state) : `Esta sesión no tiene un flujo.\n${FLOW_USAGE}`, "info"); return; }
		if (args === "stop") {
			if (!state) { ctx.ui.notify("Esta sesión no tiene un flujo.", "info"); return; }
			if (session.implementing && !ctx.isIdle()) ctx.abort();
			// La sesión vuelve al repo principal aunque no se pueda guardar la pausa: el motivo se avisa.
			try { if (state.status === "running") await session.pause(ctx, "Pausado con /omi-flow stop"); }
			finally { await session.unbind(ctx); }
			ctx.ui.notify(`La sesión volvió al repo principal. El flujo #${state.issue.number} queda pausado con su worktree: /omi-flow #${state.issue.number} lo retoma.`, "info");
			return;
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error("Esperá a que termine el turno antes de mover el flujo.");
		if (state?.status === "running") { ctx.ui.notify(`El flujo #${state.issue.number} ya está corriendo.\n${statusText(state)}`, "info"); return; }
		const issue = /^#?(\d+)$/.exec(args)?.[1];
		if (state && (!args || Number(issue) === state.issue.number)) { await resume(session, ctx, await readFlowState(state.commonDir, state.issue.number) ?? state); return; }
		if (state) throw new Error(`Esta sesión ya tiene el flujo #${state.issue.number}. Seguilo con /omi-flow, o salí con /omi-flow stop antes de empezar otro.`);
		if (!args) throw new Error(`Esta sesión no tiene un flujo pausado.\n${FLOW_USAGE}`);
		if (deps.offline) throw new Error("OMI Flow necesita GitHub: quitá --offline o PI_OFFLINE.");
		if (!ctx.isProjectTrusted()) throw new Error("OMI Flow necesita un proyecto de confianza.");
		await begin(session, ctx, issue ? { issue: Number(issue) } : { text: args });
	};
	pi.registerCommand("omi-flow", {
		description: "OMI Flow: /omi-flow #N toma el issue, /omi-flow <pedido> lo crea, /omi-flow retoma, status y stop",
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
		if (session.hostBusy || session.driving) {
			const failed = await record(session, event.text, false);
			const doing = session.doing ? ` OMI sigue con lo suyo: ${terminalSafe(session.doing)}.` : "";
			// Con el PR ya abierto, el cuerpo no cambia: la indicación queda en el estado del flujo.
			const where = state.pr ? "queda en el estado del flujo" : "le llega al próximo step y va en el cuerpo del PR";
			ctx.ui.notify(failed ? `No se pudo anotar tu indicación (${failed}): escribila de nuevo cuando el flujo te pregunte o con /omi-flow pausado.` : `Anotado para el flujo #${state.issue.number}: ${where}.${doing}`, failed ? "warning" : "info");
			return { action: "handled" as const };
		}
	});
	pi.on("before_agent_start", (event) => {
		const state = session.state;
		if (!state) return;
		event.systemPromptOptions.cwd = state.worktree;
		event.systemPromptOptions.sections ??= {};
		event.systemPromptOptions.sections.omi_flow = flowSection(state, session.implementing);
	});
	pi.on("tool_call", (event) => {
		if (session.fenced && !(IMPLEMENTER_TOOLS as readonly string[]).includes(event.toolName)) return { block: true, reason: `El Implementador de OMI Flow no usa ${event.toolName}: trabajá con ${IMPLEMENTER_TOOLS.join(", ")}.` };
		if (!session.implementing && event.toolName.startsWith("omi_flow_")) return { block: true, reason: "Sólo el Implementador de un flujo usa esta tool." };
	});
}

export function flowExtension(io: Io, args: readonly string[], deps: FlowExtensionDeps): Exclude<InlineExtension, ExtensionFactory> {
	return { name: "omi-flow", factory: async (pi: ExtensionAPI) => {
		// Pi lee sus rutas al importarse: se importa al cargar la extensión, no con el módulo.
		const cli = (await import("@earendil-works/pi-coding-agent")).parseArgs([...args]);
		await registerWorkspaceTools(pi, deps.link, io.cwd);
		const session = new FlowSession(pi, io, deps.link, cli, deps);
		registerFlowTools(pi, session);
		registerCommand(pi, session, deps);
		registerTurns(pi, session);
		pi.on("session_start", async (event, ctx) => { await session.restore(ctx, event.reason === "reload" ? "reload" : "start"); });
		pi.on("session_tree", async (_event, ctx) => { await session.restore(ctx, "tree"); });
		pi.on("session_shutdown", async () => { await session.shutdown(); });
	} };
}
