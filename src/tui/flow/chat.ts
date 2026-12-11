// El pedido cuando `/omi-flow` no trae texto y la sesión no tiene un flujo pausado (#133, Fase 4): la conversación de esta sesión, los mensajes de la persona y las
// respuestas del modelo. OMI arma ese texto, así que lo publica con los secretos tapados y cada mensaje en un bloque de código: en GitHub no queda activa ni una
// mención ni un link. Las tools, el razonamiento y los mensajes del propio flujo no cuentan, ni lo que pasó en un flujo anterior de la sesión: el chat empieza en la
// última ancla del flujo (cada flujo, al atarse a la sesión o soltarla, deja una).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redact } from "../../flow/findings.ts";
import { cutMarked, fence } from "../../flow/lenses.ts";
import type { FlowRequest } from "../../flow/request.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { FLOW_ANCHOR } from "./session.ts";

/** Cuánto del chat entra en el pedido, en caracteres: el issue tiene un tope y el pedido va entero arriba. El último mensaje de la persona va siempre. */
const CHAT_BUDGET = 40_000;
const WHO = { user: "Persona", assistant: "Modelo" } as const;
type Turn = { who: keyof typeof WHO; text: string };

/** El texto de un mensaje: el de sus partes de texto. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((part: unknown) => part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : []).join("\n");
}

/** Los turnos del chat desde la última ancla de un flujo, con los secretos tapados. */
function turnsOf(ctx: Pick<ExtensionContext, "sessionManager">): Turn[] {
	const branch = ctx.sessionManager.getBranch(), from = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === FLOW_ANCHOR) + 1;
	const turns: Turn[] = [];
	for (const entry of branch.slice(from)) {
		if (entry.type !== "message") continue;
		const { role, content } = entry.message as unknown as { role?: string; content?: unknown };
		if (role !== "user" && role !== "assistant") continue;
		const text = redact(terminalSafe(textOf(content))).trim();
		if (text) turns.push({ who: role, text });
	}
	return turns;
}

/** La conversación de la sesión como pedido. Sin mensajes de la persona, falla: no hay qué pedir. Con más de lo que entra va primero el último mensaje de la persona y
 * después, de los más nuevos a los más viejos, lo que cabe (lo que no entra termina en «… (+N caracteres)»); el texto dice cuántos mensajes quedaron afuera. */
export function chatRequest(ctx: Pick<ExtensionContext, "sessionManager">): Extract<FlowRequest, { text: string }> {
	const turns = turnsOf(ctx), last = turns.findLastIndex((turn) => turn.who === "user");
	if (last < 0) throw new Error("Esta sesión no tiene un flujo pausado ni una conversación para tomar como pedido.\nUso: /omi-flow #N o el link del issue · /omi-flow <pedido> · /omi-flow (retoma el pausado, o toma el chat si no hay)");
	const block = (turn: Turn, max: number) => `**${WHO[turn.who]}**\n\n${fence(cutMarked(turn.text, max))}`;
	const picked = new Map<number, string>();
	let used = 0;
	const take = (index: number, max: number) => { const text = block(turns[index]!, max); picked.set(index, text); used += text.length + 2; };
	take(last, CHAT_BUDGET / 2);
	for (let index = turns.length - 1; index >= 0 && used < CHAT_BUDGET; index--) {
		if (picked.has(index)) continue;
		if (used + block(turns[index]!, CHAT_BUDGET).length + 2 <= CHAT_BUDGET) { take(index, CHAT_BUDGET); continue; }
		// El que no entra va cortado en lo que queda, y con él se termina.
		take(index, Math.max(0, CHAT_BUDGET - used - 100));
		break;
	}
	const kept = [...picked.keys()].sort((a, b) => a - b), left = turns.length - kept.length;
	const first = turns[kept.find((index) => turns[index]!.who === "user")!]!.text;
	return {
		text: [`Pedido tomado del chat de la sesión de OMI.${left ? (left === 1 ? " Un mensaje queda afuera: no entra." : ` Quedan afuera ${left} mensajes: no entran.`) : ""}`, ...kept.map((index) => picked.get(index)!)].join("\n\n"),
		title: first.split("\n").find((line) => line.trim()) ?? "Pedido del chat", chat: true,
	};
}
