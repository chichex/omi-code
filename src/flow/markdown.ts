// Markdown seguro para GitHub: todo dato (modelo, comandos, persona) pasa por text, code, cell, prose o codeBlock y en
// GitHub nada queda activo. Lo usa OMI Flow.

// Controles, bidi e invisibles se ven como escapes; nunca se publican crudos.
const visible = (value: string) => value.replace(/\r\n?/g, "\n").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, (c) => c === "\n" || c === "\t" ? c : `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`);
// Texto del modelo, de un comando o de la persona: en GitHub nada queda activo. Una palabra que podría
// enlazar, avisar o referenciar (URL, www., correo, @mención, #123, GH-123) va entera como código; el
// resto escapa HTML y la sintaxis de links, imágenes y código. Los saltos no abren bloques nuevos.
const LINKABLE = /:\/\/|www\.|@|#\d|\bgh-\d/i;
const escaped = (value: string) => value.replace(/[\\`[\]]/g, "\\$&").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const text = (value: string) => visible(value).split(/(\s+)/).map((part, i) => i % 2 ? part.replace(/\n/g, "<br>") : LINKABLE.test(part) ? code(part) : escaped(part)).join("");
/** El largo de la racha de backticks más larga de `value`, o 0. Se recorre de a una: pasar cada racha como argumento de `Math.max` tira un
 * RangeError con unos 125 000 (un texto de cientos de miles de caracteres que alterna backticks y letras). Ej.: «a```b`» → 3. */
export function longestTicks(value: string): number {
	let longest = 0;
	for (const run of value.matchAll(/`+/g)) if (run[0].length > longest) longest = run[0].length;
	return longest;
}
// Código en línea con una cerca más larga que cualquier racha de backticks del contenido.
export function code(value: string): string {
	const content = visible(value).replace(/\n/g, " ↵ ");
	const fence = "`".repeat(longestTicks(content) + 1);
	const pad = /^[` ]|[` ]$/.test(content) ? " " : "";
	return `${fence}${pad}${content}${pad}${fence}`;
}
// Texto de un hallazgo o una decisión: el modelo escribe `código` entre backticks y text() los escapa, así que en
// GitHub se veían «\`» literales. Acá un span balanceado (misma racha de backticks al abrir y al cerrar, en la misma
// línea, como en CommonMark) va por code(); el resto, por text(). Un backtick suelto sigue escapado. Un span con «<!--»
// va como texto: así nada de los datos imita un marcador de OMI, tampoco dentro del código.
// Ej.: «falla `npm test` en [x](http://a)» → «falla `npm test` en `[x](http://a)`» (el link, como código: inerte).
export function prose(value: string): string {
	let out = "", from = 0, i = value.indexOf("`");
	while (i >= 0) {
		const open = /`+/y; open.lastIndex = i; const run = open.exec(value)![0];
		const close = new RegExp(`(?<!\`)${run}(?!\`)`, "g"); close.lastIndex = i + run.length;
		const end = close.exec(value), inner = end ? value.slice(i + run.length, end.index) : "";
		if (!end || !inner.trim() || inner.includes("\n") || inner.includes("<!--")) { i = value.indexOf("`", i + run.length); continue; }
		out += text(value.slice(from, i)) + code(inner); from = end.index + run.length; i = value.indexOf("`", from);
	}
	return blockStart(out + text(value.slice(from)));
}
// prose() va dentro de un ítem de lista: «- [x] hecho», «# título» o «1. uno» al principio abrirían otra viñeta, un
// título o una lista numerada. Se escapa sólo ese marcador. Ej.: «  - - [x] hecho» → «  - \- \[x\] hecho».
const blockStart = (value: string) => value.replace(/^(\d{1,9})([.)])(?= |$)/, "$1\\$2").replace(/^([-+*]|#{1,6})(?= |$)/, "\\$1");
// En una tabla de GFM el pipe separa celdas incluso dentro del código: se escapa siempre.
export const cell = (value: string) => value.replace(/\|/g, "\\|");
// Bloque cercado e indentado: ninguna línea empieza en la primera columna y la cerca es más larga que
// cualquier racha de backticks del contenido.
export function codeBlock(value: string): string[] {
	const shown = visible(value), content = shown.split("\n");
	const fence = "`".repeat(Math.max(3, longestTicks(shown) + 1));
	return [fence, ...content, fence].map((l) => `  ${l}`.trimEnd() || "  ");
}
