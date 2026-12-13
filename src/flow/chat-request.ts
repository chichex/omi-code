// El pedido tomado del chat de la sesión (#133, Fase 4): cómo se arma cada mensaje en el texto del pedido (lo escribe tui/flow/chat.ts) y cómo se lee de vuelta lo que escribió la persona
// (lo usa `disambiguation` para comprobar una cita). Armar y leer van juntos para que no se desfasen. Lógica pura.
import { uncut } from "./findings.ts";
import { cutMarked, fence } from "./lenses.ts";

/** Cómo se rotula cada mensaje del chat en el pedido. */
export const CHAT_WHO = { user: "Persona", assistant: "Modelo" } as const;
export type ChatWho = keyof typeof CHAT_WHO;

/** Un mensaje del chat como bloque del pedido: su rótulo y el texto en una cerca, cortado en `max` caracteres (con su marca si pasa). */
export const chatBlock = (who: ChatWho, text: string, max: number): string => `**${CHAT_WHO[who]}**\n\n${fence(cutMarked(text, max))}`;

const HEADER = /^\*\*(Persona|Modelo)\*\*$/;
const OPEN = /^(`{3,})$/;
/** Lo que escribió la persona en un pedido tomado del chat, un texto por mensaje: sin el aviso del principio, sin los rótulos, sin las cercas, sin las respuestas del modelo y sin la marca «… (+N caracteres)» de un mensaje cortado.
 * Una cerca es más larga que cualquier racha de backticks de su contenido, así que su cierre es la primera línea igual a su apertura. Un bloque que no cierra no cuenta. */
export function chatPersonTurns(request: string): string[] {
	const lines = request.split("\n"), turns: string[] = [];
	for (let index = 0; index < lines.length; index++) {
		const who = HEADER.exec(lines[index]!)?.[1], ticks = lines[index + 1] === "" ? OPEN.exec(lines[index + 2] ?? "")?.[1] : undefined;
		if (!who || !ticks) continue;
		const end = lines.indexOf(ticks, index + 3);
		if (end < 0) break;
		if (who === CHAT_WHO.user) turns.push(uncut(lines.slice(index + 3, end).join("\n")));
		index = end;
	}
	return turns;
}
