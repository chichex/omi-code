import type { ExtensionContext, ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";
import { FEEDBACK_REPO, feedbackGitHub, type FeedbackAccount, type FeedbackGitHub } from "../feedback/github.ts";
import { reserveFeedbackAttempt } from "../feedback/ledger.ts";
import { FeedbackDetector, type FeedbackCategory } from "../feedback/signal.ts";
import { askQuestions, canAsk } from "./questions/ask.ts";

const ACCEPT = "Activar en esta sesión";
const DENY = "Dejar desactivado";
type ActiveConsent = { readonly control: AbortController; readonly account: FeedbackAccount };

async function confirmFeedback(ctx: ExtensionContext, account: FeedbackAccount, signal: AbortSignal): Promise<boolean> {
	const detail = [
		`Destino: github.com/${FEEDBACK_REPO}. Es público: cualquiera puede leer el issue y ver a @${account.login} como autor de GitHub.`,
		"OMI estima problemas a partir de señales claras en el chat y fallos de herramientas. Sólo envía un título y cuerpo de plantilla; nunca tus mensajes, código, rutas, datos personales ni credenciales.",
		"Máximo un intento por 24 h y uno por categoría cada 7 días en esta instalación. No hay reintentos automáticos.",
		"Dura esta sesión. /omi-feedback desactivar cancela los envíos pendientes; no retira lo que GitHub ya recibió.",
	].join("\n\n");
	const answer = await askQuestions(ctx, { title: "Feedback automático de OMI Code", questions: [{ id: "feedback", header: "Feedback", question: "¿Autorizar la publicación automática de feedback público?", detail,
		options: [{ label: DENY, description: "No analiza señales ni publica feedback." }, { label: ACCEPT, description: "Habilita publicaciones públicas con esa cuenta hasta salir o desactivar." }],
		multiSelect: false, recommended: false, freeText: false,
	}] }, { signal });
	return answer.status === "answered" && answer.answers[0]?.options[0] === ACCEPT;
}

interface FeedbackDeps { github?: FeedbackGitHub; reserve?: typeof reserveFeedbackAttempt }
export function feedbackExtension(dir: string, offline: boolean, deps: FeedbackDeps = {}): Exclude<InlineExtension, ExtensionFactory> {
	const github = deps.github ?? feedbackGitHub(dir);
	const reserve = deps.reserve ?? reserveFeedbackAttempt;
	return { name: "omi-feedback", factory: pi => {
		const detector = new FeedbackDetector();
		let activation: AbortController | undefined;
		let consent: ActiveConsent | undefined;
		let sending = false, humanPrompt = false, observing = false;
		const revoke = () => {
			activation?.abort(); activation = undefined;
			consent?.control.abort(); consent = undefined;
			humanPrompt = observing = false;
			detector.clear();
		};
		const available = (ctx: ExtensionContext) => !offline && canAsk(ctx);

		async function enable(ctx: ExtensionContext): Promise<void> {
			if (activation || consent) return;
			const control = new AbortController(); activation = control;
			const { signal } = control;
			try {
				const account = await github.inspect(signal);
				if (signal.aborted || !(await confirmFeedback(ctx, account, signal)) || signal.aborted) return;
				consent = { control, account };
				ctx.ui.notify("Feedback público activado para esta sesión. Revocalo con /omi-feedback desactivar.", "info");
			} catch {
				if (!signal.aborted) ctx.ui.notify("Feedback desactivado: no se pudo verificar la cuenta de gh o el repositorio público con Issues habilitados.", "warning");
			} finally { if (activation === control) activation = undefined; }
		}

		async function deliver(category: FeedbackCategory, active: ActiveConsent, ctx: ExtensionContext): Promise<void> {
			const { signal } = active.control;
			sending = true;
			try {
				if (!(await reserve(dir, category, Date.now(), signal)) || signal.aborted) return;
				const url = await github.publish(category, active.account, signal);
				if (!signal.aborted) ctx.ui.notify(`Feedback público publicado: ${url}`, "info");
			} catch {
				if (!signal.aborted) ctx.ui.notify("No se confirmó el envío de feedback a GitHub. No se reintentará.", "warning");
			} finally { sending = false; }
		}

		pi.registerCommand("omi-feedback", { description: "Estado y consentimiento para feedback automático público (activar / desactivar)", async handler(args, ctx) {
			const action = args.trim().toLowerCase();
			if (action === "desactivar") {
				revoke();
				if (canAsk(ctx)) ctx.ui.notify("Feedback automático desactivado para esta sesión.", "info");
				return;
			}
			if (!canAsk(ctx)) return;
			if (offline) { ctx.ui.notify("Feedback automático no disponible en modo offline.", "info"); return; }
			if (action === "activar" && !consent) {
				if (!ctx.isIdle()) { ctx.ui.notify("Activá el feedback cuando el agente esté en reposo.", "info"); return; }
				await enable(ctx); return;
			}
			const status = consent ? "activado" : "desactivado";
			ctx.ui.notify(`Feedback automático ${status} en esta sesión. Usá /omi-feedback activar o /omi-feedback desactivar.`, "info");
		} });

		pi.on("input", (event, ctx) => {
			if (!consent || !available(ctx)) return;
			humanPrompt = event.source === "interactive" && event.streamingBehavior === undefined && !event.images?.length && ctx.isIdle() && !ctx.hasPendingMessages();
			if (!humanPrompt) { observing = false; detector.clear(); return; }
			const category = detector.input(event, performance.now());
			// No se devuelve ni espera nada: el input sigue por el pipeline normal de Pi.
			if (category && !sending) void deliver(category, consent, ctx).catch(() => {});
		});
		pi.on("agent_start", () => { observing = humanPrompt; humanPrompt = false; });
		pi.on("tool_execution_end", (event, ctx) => { if (observing && consent && available(ctx)) detector.tool(event, performance.now()); });
		pi.on("agent_settled", ({ aborted }) => {
			if (aborted || !observing) detector.clear(); else detector.finishTurn();
			humanPrompt = observing = false;
		});
		pi.on("session_start", revoke);
		pi.on("session_shutdown", revoke);
		pi.on("session_before_switch", revoke);
		pi.on("session_before_fork", revoke);
		pi.on("session_before_tree", revoke);
		pi.on("session_tree", revoke);
	} };
}
