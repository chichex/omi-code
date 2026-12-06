// El chat vale como autorización de alcance. El agente registra el acuerdo con la cita textual de la
// persona y el host la busca en los mensajes de la persona de esta sesión: nunca en texto del modelo,
// resultados de tools ni mensajes que mandó una extensión (Pi también los guarda con rol "user").
// Sin cita, OMI le pregunta a la persona en la TUI (pedido del dueño, 2026-11-28, tras #102): nunca
// «escribí esta frase en el chat y después /omi-work resume».
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inspectCheckout, type CheckoutSnapshot } from "../harness/git.ts";
import { transition, type WorkflowEvent } from "../harness/state.ts";
import type { Workflow } from "../harness/model.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { updateIssueSection } from "./development-issue.ts";
import { decideAlone, decidesNow } from "./development-autonomy.ts";

const MAX_RECENT = 200;
const normalize = (value: string) => value.normalize("NFC").replace(/\s+/g, " ").trim();
// Texto de la persona mostrado en la TUI: sin controles ni secuencias de terminal.
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
const extensionMessages = new WeakMap<DevelopmentSession, { known: Set<string>; recent: Set<string> }>();

// known: mensajes propios del harness que pueden quedar en sesiones anteriores a este proceso.
export function trackExtensionMessages(pi: ExtensionAPI, session: DevelopmentSession, known: readonly string[]): void {
	const sent = { known: new Set(known.map(normalize)), recent: new Set<string>() };
	extensionMessages.set(session, sent);
	pi.on("input", (event) => {
		if (event.source !== "extension") return;
		sent.recent.add(normalize(event.text));
		if (sent.recent.size > MAX_RECENT) sent.recent.delete(sent.recent.values().next().value!);
	});
}
function personMessages(session: DevelopmentSession, ctx: ExtensionContext): string[] {
	const sent = extensionMessages.get(session);
	return ctx.sessionManager.getBranch().flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const content = entry.message.content;
		const text = normalize(typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"));
		return sent?.known.has(text) || sent?.recent.has(text) ? [] : [text];
	});
}
export function personSaid(session: DevelopmentSession, ctx: ExtensionContext, quote: string): boolean {
	const wanted = normalize(quote);
	return !!wanted && personMessages(session, ctx).some((message) => message.includes(wanted));
}
// Una cita trivial («a», «ok», «dale») aparece en casi cualquier mensaje: no prueba qué autorizó la persona.
const MIN_WORDS = 3; const MIN_CHARS = 15;
function meaningful(quote: string): boolean {
	const words = quote.match(/[\p{L}\p{N}]+/gu) ?? [];
	return words.length >= MIN_WORDS || words.join("").length >= MIN_CHARS;
}
/** La cita de un acuerdo que la persona confirmó en la TUI. La pone OMI: el modelo no puede citarla del chat.
 * Es texto fijo para no cambiar el esquema guardado (un binario anterior rechaza campos nuevos). */
export const TUI_AGREEMENT_QUOTE = "Sí en la TUI";
/** La cita de un acuerdo que OMI registró sola porque Foundations dice Dudas = decidir solo (#115). La pone OMI. */
export const DECIDED_AGREEMENT_QUOTE = "Decidido por OMI (Dudas: decidir solo)";
export const AGREEMENT_TITLE = "Confirmar acuerdo de alcance";
export const AGREEMENT_DECLINED = "La persona no confirmó el acuerdo en la TUI: no se registró nada y la receta sigue como estaba. El turno termina acá: esperá lo que diga la persona en el chat.";
// Con cambios sin commitear no hay base para la receta nueva y en Preparar receta el agente ya no puede commitearlos.
const DIRTY_REPLAN = "El checkout tiene cambios sin commitear y un replan rehace la receta sobre lo commiteado: no se registró el acuerdo ni se le preguntó nada a la persona. Commiteá el paso activo con sus verdes (omi_workflow_commit) y volvé a pedir el acuerdo con agreed y replan:true. Si el paso no llega al verde por lo que cambia el alcance, deshacé sus cambios con edit hasta dejar el checkout limpio y volvé a pedirlo. Para sólo anotar el acuerdo, sin rehacer la receta, usá replan:false.";
const NO_UI = "Sin quote, OMI le pide el sí a la persona en la TUI, y esta sesión no tiene UI interactiva. Citá en quote un fragmento textual de un mensaje de la persona.";
/** quote ausente: OMI le pregunta a la persona en la TUI. */
export interface AgreementInput { quote?: string | undefined; summary: string; replan: boolean }
/** registered: false si la persona dijo que no en la TUI. note: el aviso de la sección del issue, o el del no. */
export interface AgreementResult { registered: boolean; note: string }
/** Las citas fijas que pone OMI y cuándo. Ninguna vale como cita del chat. */
const FIXED_QUOTES = [[TUI_AGREEMENT_QUOTE, "cuando la persona confirma en la TUI"], [DECIDED_AGREEMENT_QUOTE, "cuando registra sola el acuerdo porque Foundations dice Dudas = decidir solo"]] as const;
const WITHOUT_QUOTE = "Mandá agreed sin quote: OMI le pregunta a la persona en la TUI o, con Dudas = decidir solo, lo registra sola.";
function checkQuote(session: DevelopmentSession, ctx: ExtensionContext, quote: string): void {
	const fixed = FIXED_QUOTES.find(([text]) => normalize(quote).toLowerCase() === text.toLowerCase());
	if (fixed) throw new Error(`«${fixed[0]}» la pone OMI ${fixed[1]}: no vale como cita del chat. ${WITHOUT_QUOTE}`);
	if (!meaningful(quote)) throw new Error(`La cita es demasiado corta: tiene que tener al menos ${MIN_WORDS} palabras o ${MIN_CHARS} letras o números del mensaje de la persona, para que un fragmento trivial no valide. Citá la frase que autoriza el cambio.`);
	if (!personSaid(session, ctx, quote)) throw new Error("La cita no aparece textual en ningún mensaje de la persona en esta sesión. Citá un fragmento exacto de lo que escribió, sin comillas: no valen tu propio texto, resultados de tools, el issue ni mensajes de OMI.");
}
function proposal(state: Workflow, input: AgreementInput): string {
	const recipe = !input.replan ? "La receta no se rehace: el acuerdo se anota en la sección del issue." : state.recipe ? "La receta se rehace con este acuerdo y se vuelve a aprobar; los pasos commiteados quedan como base." : "Todavía no hay receta: se arma con este acuerdo.";
	return `Acuerdo que propone el agente:\n${plain(input.summary)}\n\n${recipe}\n\nSí lo registra como tuyo («${TUI_AGREEMENT_QUOTE}»). No o Esc no registra nada.`;
}
// Devuelve si se registró y el aviso de la sección del issue. Una cita trivial o que no aparece se rechaza.
export async function registerAgreement(session: DevelopmentSession, input: AgreementInput, ctx: ExtensionContext): Promise<AgreementResult> {
	const state = session.current(ctx);
	// #115: un cambio de alcance sin cita es una duda. Con Dudas = decidir solo, OMI lo registra sin preguntar y lo anota.
	// Con decidir_tras_receta, sólo desde la receta aprobada: antes le pregunta a la persona.
	const decided = input.quote === undefined && decidesNow(await session.foundations.rules(ctx, state), state);
	if (input.quote !== undefined) checkQuote(session, ctx, input.quote);
	else if (!decided && !ctx.hasUI) throw new Error(NO_UI);
	const quote = input.quote ?? (decided ? DECIDED_AGREEMENT_QUOTE : TUI_AGREEMENT_QUOTE);
	// Un replan rehace la receta sobre el código de los pasos commiteados, que pasa a ser la base explorada.
	const clean = async (): Promise<CheckoutSnapshot | undefined> => {
		if (!input.replan) return undefined;
		const snapshot = await inspectCheckout(state.checkout, session.runner, session.lifecycle.signal);
		if (!snapshot.clean) throw new Error(DIRTY_REPLAN);
		return snapshot;
	};
	let snapshot = await clean();
	const event = (): WorkflowEvent => ({ type: "agreed", quote, summary: input.summary, replan: input.replan, ...(snapshot ? { fingerprint: snapshot.fingerprint } : {}) });
	// Lo que el reducer rechazaría (pausado, vueltas agotadas, tope de acuerdos) falla antes de preguntarle a la persona.
	transition(state, event(), session.now());
	if (input.quote === undefined && !decided) {
		// Sólo el sí de la UI registra el acuerdo; ni el texto del modelo ni una tool lo reemplazan.
		if (!(await session.confirm(ctx, AGREEMENT_TITLE, proposal(state, input)))) return { registered: false, note: AGREEMENT_DECLINED };
		await session.assertUnchanged(state, ctx);
		snapshot = await clean();
	}
	await session.apply(event(), ctx);
	if (decided) await decideAlone(session, ctx, { brake: "agreement", rule: "dudas", choice: "registrar el acuerdo que propone el agente", detail: input.summary });
	const replanned = input.replan && state.recipe !== null;
	const origin = decided ? "Acuerdo registrado por OMI (Dudas: decidir solo)" : input.quote === undefined ? "Acuerdo registrado con tu sí en la TUI" : `Acuerdo del chat registrado: «${plain(quote)}»`;
	ctx.ui.notify(`${origin} → ${plain(input.summary)}${replanned ? ". La receta se rehace y se vuelve a aprobar." : ""}`, "info");
	return { registered: true, note: await updateIssueSection(session, ctx) };
}
