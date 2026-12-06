// Recortes para que una persona lea: nunca parten una palabra ni un ID por la mitad y, si cortan, terminan en «…».
// Sin imports: lo usan módulos puros que el estado importa (autonomy.ts), así no hay ciclos.

// Un par sustituto (un emoji, por ejemplo) no queda partido al final del corte.
const whole = (value: string) => /[\ud800-\udbff]$/.test(value) ? value.slice(0, -1) : value;
// Lo que sobra al final de un corte: espacios y separadores sueltos. Ej.: «slug · alta ·» → «slug · alta».
const dangling = /[\s,;:·–-]+$/u;

/** Hasta `max` caracteres en una sola línea; corta en el último espacio y agrega «…». Ej.: shorten("uno dos tres", 9) → "uno dos…".
 * Sólo una palabra más larga que `max` se corta por dentro: no hay otro límite donde cortarla. */
export function shorten(value: string, max: number): string {
	const line = value.replace(/\s+/g, " ").trim();
	if (line.length <= max) return line;
	return clipAt(line, max, / /g);
}
/** Como shorten, pero conserva los saltos de línea (la estructura de un detalle con ítems): corta en el último espacio o salto. */
export function clipText(value: string, max: number): string {
	const text = value.trim();
	return text.length <= max ? text : clipAt(text, max, /\s/g);
}
function clipAt(value: string, max: number, space: RegExp): string {
	const room = whole(value.slice(0, max - 1));
	// Si lo que sigue al lugar disponible es un espacio, la última palabra entra entera.
	const cut = new RegExp(space.source).test(value.charAt(room.length)) ? room.length : Math.max(-1, ...[...room.matchAll(space)].map((m) => m.index));
	const head = cut > 0 ? room.slice(0, cut) : room;
	return `${head.replace(dangling, "") || head}…`;
}
