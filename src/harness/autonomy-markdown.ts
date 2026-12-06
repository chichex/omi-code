// Lo que OMI decidió sola (#115), en Markdown para GitHub: el comentario del PR y la sección del cuerpo. Antes salía un
// párrafo de hasta 2.000 caracteres con «review:<uuid>:<slug>: texto» unidos por « · » y cortado a mitad de un ID;
// el dueño dijo del #124 que no se entendía. Ahora: qué pasó, qué regla se aplicó, el próximo paso y una lista.
// Todo dato pasa por prose(): en GitHub nada queda activo.
import { AUTONOMY_RULES, BRAKE_LABELS, autonomyLine, autonomyParts, type AutonomyEntry } from "./autonomy.ts";
import { prose } from "./markdown.ts";

/** El comentario del PR. La primera línea es el marcador que busca notePendingAutonomy (y omiAuthored) para no
 * repetirlo; la segunda empieza con «**OMI decidió sola** ·». Ej.:
 * «<!-- omi-development:autonomy id=autonomy:3 -->\n**OMI decidió sola** · Intentos agotados\n\n- **Qué pasó:** …». */
export function autonomyComment(e: AutonomyEntry): string {
	const { head, title, items } = autonomyParts(e);
	return [`<!-- omi-development:autonomy id=${e.id} -->`, `**OMI decidió sola** · ${BRAKE_LABELS[e.brake]}`, "",
		`- **Qué pasó:** ${prose(head)}`, `- **Regla aplicada:** «${AUTONOMY_RULES[e.rule]}», de Foundations`, `- **Próximo paso:** ${prose(e.choice)}`,
		...(items.length ? [`- **${prose(title.replace(/:$/, "") || "Detalle")}:**`, ...items.map((i) => `  - ${prose(i)}`)] : [])].join("\n");
}
/** La entrada en la sección «Decisiones que tomó OMI» del cuerpo del PR: su línea y, debajo, los ítems. */
export const autonomyBodyLines = (e: AutonomyEntry): string[] => [`- ${prose(autonomyLine(e))}`, ...autonomyParts(e).items.map((i) => `  - ${prose(i)}`)];
