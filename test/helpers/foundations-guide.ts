// Teclas para /omi-foundations real, a partir de lo que se ve: el camino, la puerta de cada bloque, sus preguntas y
// el resumen. Si aparece una pantalla inesperada, cancelarla no simula que se guardó.
import { KEYS, typed } from "./questions.ts";
import { optionKey } from "./process-flow.ts";

const titleOf = (screen: string) => screen.split("\n")[0] ?? "";
export const isPath = (screen: string) => /¿Cómo querés configurar OMI en este repo\?/.test(screen);
export const isSummary = (screen: string) => / · Resumen /.test(titleOf(screen));
/** El bloque de la pantalla, por ejemplo «Comandos» en «Foundations · acme/app · 2/7 Comandos · Reglas». */
export const blockOf = (screen: string) => / · \d\/7 (\S+)/.exec(titleOf(screen))?.[1];
const isGate = (screen: string) => / · hoy: /.test(screen) && /\b1\. Mantener\b/.test(screen);
type Keys = (screen: string) => readonly string[];

/** Camino en detalle: Cambiar abre los bloques de `change` (con sus teclas) y el resto se mantiene; en el resumen,
 * `summary` (por defecto 1, Guardar: el orden es fijo y una opción puede quedar fuera de la pantalla). */
export function inDetail(change: Record<string, Keys> = {}, summary: Keys = () => ["1"]): Keys {
	return (screen) => {
		if (isPath(screen)) return [optionKey(screen, /^Configurar en detalle/)];
		if (isSummary(screen)) return summary(screen);
		const block = blockOf(screen);
		if (isGate(screen)) return [block && change[block] ? "2" : "1"];
		return block && change[block] ? change[block](screen) : [KEYS.esc];
	};
}
/** Un camino rápido y Guardar: f → 2 → 1. */
export function quick(path: RegExp, summary: Keys = () => ["1"]): Keys {
	return (screen) => isPath(screen) ? [optionKey(screen, path)] : isSummary(screen) ? summary(screen) : [KEYS.esc];
}
/** Mantener todo y, si hay algo que Guardar (por ejemplo, crear el bloque que falta), guardarlo. */
export const keepAndSave: Keys = inDetail();

/** Las teclas del bloque Comandos que reemplazan la primera regla, o la quitan si `rule` es vacía (sin reglas, la agregan). */
export function editFirstRule(rule: string): Keys {
	let changed = false;
	return (screen) => {
		if (/¿Qué comandos te piden confirmación/.test(screen)) {
			const keys = [optionKey(screen, /^Cambiar reglas/)];
			return /Permitidos/.test(screen.split("\n").slice(0, 3).join("\n")) ? [...keys, "1", KEYS.enter] : keys;
		}
		if (/¿Qué cambiás en las reglas\?/.test(screen)) {
			if (changed) return [optionKey(screen, /^Listo/)];
			if (/Regla 1 · /.test(screen)) return [optionKey(screen, /^Regla 1 · /)];
			return rule ? [optionKey(screen, /^Agregar regla/)] : [optionKey(screen, /^Listo/)];
		}
		if (/¿Qué hacés con esta regla\?/.test(screen)) { changed = true; return rule ? [optionKey(screen, /^Escribir otra respuesta/), ...typed(rule), KEYS.enter] : [optionKey(screen, /^Quitar regla/)]; }
		if (/¿Qué regla querés agregar\?/.test(screen)) { changed = true; return [optionKey(screen, /^Escribir otra respuesta/), ...typed(rule), KEYS.enter]; }
		return [KEYS.esc];
	};
}
/** En detalle, cambiar la primera regla y, en el resumen, `summary` (por defecto Guardar). */
export function changeFirstRule(rule: string, summary?: Keys): Keys {
	return inDetail({ Comandos: editFirstRule(rule) }, summary);
}
