// El pedido cuando `/omi-flow` no trae texto y la sesión no tiene un flujo pausado (#133, Fase 4): la conversación de esta sesión, los mensajes de la persona y las
// respuestas del modelo. OMI arma ese texto, así que lo publica con los secretos tapados y cada mensaje en un bloque de código: en GitHub no queda activa ni una
// mención ni un link. Las tools, el razonamiento y los mensajes del propio flujo no cuentan.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redact } from "../../flow/findings.ts";
import { fence } from "../../flow/lenses.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import type { FlowRequest } from "../../flow/request.ts";

/** Cuánto del chat entra en el pedido, en caracteres: el issue tiene un tope y el pedido va entero arriba. */
const CHAT_BUDGET = 40_000;
const WHO = { user: "Persona", assistant: "Modelo" } as const;

/** El texto de un mensaje: el de sus partes de texto. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((part: unknown) => part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : []).join("\n");
}

/** La conversación de la sesión como pedido. Sin mensajes, falla: no hay qué pedir. Con más de lo que entra, van los más nuevos y el texto dice cuántos quedaron afuera. */
export function chatRequest(ctx: Pick<ExtensionContext, "sessionManager">): Extract<FlowRequest, { text: string }> {
	const turns: { who: keyof typeof WHO; text: string }[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message") continue;
		const { role, content } = entry.message as unknown as { role?: string; content?: unknown };
		if (role !== "user" && role !== "assistant") continue;
		const text = redact(terminalSafe(textOf(content))).trim();
		if (text) turns.push({ who: role, text });
	}
	if (!turns.some((turn) => turn.who === "user")) throw new Error("Esta sesión no tiene un flujo pausado ni una conversación para tomar como pedido.\nUso: /omi-flow #N o el link del issue · /omi-flow <pedido> · /omi-flow (retoma el pausado, o toma el chat si no hay)");
	const blocks = turns.map((turn) => `**${WHO[turn.who]}**\n\n${fence(turn.text)}`);
	let used = 0, from = blocks.length;
	while (from > 0 && used + blocks[from - 1]!.length + 2 <= CHAT_BUDGET) used += blocks[--from]!.length + 2;
	// Un último mensaje que no entra solo va cortado.
	if (from === blocks.length) { const last = turns.at(-1)!; blocks[--from] = `**${WHO[last.who]}**\n\n${fence(last.text.slice(0, CHAT_BUDGET - 500))}`; }
	const left = from;
	const title = turns.find((turn) => turn.who === "user")?.text.split("\n").find((line) => line.trim()) ?? "Pedido del chat";
	return { text: [`Pedido tomado del chat de la sesión de OMI.${left ? ` Los ${left} mensajes más antiguos no entran.` : ""}`, ...blocks.slice(from)].join("\n\n"), title, chat: true };
}
