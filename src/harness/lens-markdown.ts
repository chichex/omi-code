// Avisos de los lentes en GitHub, compartidos por el cuerpo del PR y la sección del issue. Antes se volcaban los
// hallazgos crudos y el recorte por bytes se comía lentes enteros (en el #124, Calidad y Resiliencia no aparecían).
// Ahora cada lente tiene siempre su línea, con el veredicto en palabras y cuántos hallazgos tiene; debajo van sus
// primeros hallazgos en una línea cada uno, y el texto completo de lo que no se ve entero va aparte, en un <details>.
// Ej.: «- **Calidad:** ⚠️ con observaciones, no bloquea · 30 hallazgos».
import type { LensStatus } from "./lenses.ts";
import { CARRIED, LENSES, prose } from "./markdown.ts";
import { shorten } from "./words.ts";

/** Qué significan los veredictos. «fail» de un lente es un aviso: sólo un blocker de seguridad sin aceptar bloquea. */
export const LENS_ADVICE = "asesoran: «con observaciones» y «sin veredicto» son avisos y no bloquean Verificar ni el PR draft. Sólo un hallazgo blocker de seguridad bloquea; sus avisos no.";
/** Hallazgos por lente que se ven arriba, y el largo de cada uno. */
export const SHOWN = 3; const LINE = 200;
// «parte 2/7 · » sólo rastrea qué llamada del lente lo encontró: arriba no ayuda a leer. La severidad de seguridad queda.
// Ej.: «aviso · parte 1/6 · a.ts:3 · …» → «aviso · a.ts:3 · …».
export const withoutPart = (finding: string): string => finding.replace(/^((?:blocker|aviso) · )?parte \d+\/\d+ · /, "$1");

function verdict(s: LensStatus): string {
	if (s.blocking) return "⛔ bloquea: blocker de seguridad sin aceptar";
	switch (s.verdict) {
		case "pass": return "✅ aprobó";
		case "fail": return "⚠️ con observaciones, no bloquea";
		case "unknown": return s.noResult ? "❔ sin resultado (no llegó a juzgar), no bloquea" : "❔ sin veredicto, no bloquea";
		case "not-run": return "⬜ sin correr";
	}
}
/** La línea del lente, sin viñeta. acceptedMark: quién aceptó el riesgo («una persona» u «OMI»). */
export function lensHeadline(s: LensStatus, acceptedMark: string): string {
	const n = s.findings.length;
	return `**${LENSES[s.lens]}:** ${verdict(s)}${n ? ` · ${n} ${n === 1 ? "hallazgo" : "hallazgos"}` : ""}${!s.blocking && s.accepted ? acceptedMark : ""}${s.carried ? CARRIED : ""}`;
}
export interface LensMarkdownOptions {
	/** Hallazgos por lente que se ven arriba (0: sólo la línea del lente). */
	shown: number;
	/** Sangría de la línea del lente: los hallazgos van un nivel más adentro. */
	indent: string;
	acceptedMark: string;
	/** La línea que cuenta los que no se ven arriba. Ej.: n => `y ${n} más`. Sin ella, no se cuenta aparte. */
	more?: (hidden: number) => string;
}
/** visible: la línea de cada lente (nunca se omite) y sus primeros hallazgos. complete: el texto entero de cada hallazgo
 * que arriba no se ve o se ve recortado, agrupado por lente, para un <details>; count: cuántos hallazgos lleva. */
export function lensMarkdown(statuses: readonly LensStatus[], o: LensMarkdownOptions): { visible: string[]; complete: string[]; count: number } {
	const visible: string[] = [], complete: string[] = []; let count = 0;
	for (const s of statuses) {
		const short = s.findings.slice(0, o.shown).map((f) => shorten(withoutPart(f), LINE));
		const hidden = s.findings.length - short.length;
		visible.push(`${o.indent}- ${lensHeadline(s, o.acceptedMark)}`, ...short.map((f) => `${o.indent}  - ${prose(f)}`), ...(hidden && o.more && o.shown ? [`${o.indent}  - _${o.more(hidden)}_`] : []));
		const rest = s.findings.filter((f, i) => i >= short.length || short[i] !== withoutPart(f));
		if (rest.length) complete.push(`- **${LENSES[s.lens]}** (${rest.length})`, ...rest.map((f) => `  - ${prose(f)}`));
		count += rest.length;
	}
	return { visible, complete, count };
}
