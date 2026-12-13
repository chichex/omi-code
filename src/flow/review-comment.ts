// Lo que OMI Flow publica en GitHub por cada ronda de `pr` (#143): el comentario de la ronda y la respuesta a cada comentario de una
// persona. Todo texto de un lente, del Implementador o de una persona pasa primero por redact (secretos) y después por
// markdown.ts: en GitHub nada queda activo. Cada comentario lleva su marcador en la primera línea: OMI lo busca antes de publicar
// (un corte no duplica) y nunca cuenta uno suyo como hallazgo. Con el verificador (#150), cada hallazgo dice qué lentes lo vieron y por
// qué cambió su severidad, y lo descartado va aparte con su motivo.
import { lensesOf, opensRound, redact, where } from "./findings.ts";
import { code, prose } from "./markdown.ts";
import { isLocalIso, type Discarded, type Finding, type PlanRound, type Round, type Unasked } from "./state.ts";
import { clipText } from "./words.ts";

export const ROUND_MARKER = (number: number) => `<!-- omi-flow:round:${number} -->`;
/** El comentario de una ronda de `plan` (#177) y el de cada versión del plan: marcadores propios, así que ninguno es el de una ronda de `pr`. Llevan el id del flujo (los primeros 12
 * caracteres hexa de `state.id`): un issue que ya tiene el «Plan v1» de otra ejecución del flujo (publicado por la misma cuenta) no se toma por el de ésta. */
const flowTag = (flow: string): string => flow.replace(/[^0-9a-f]/gi, "").slice(0, 12).toLowerCase();
export const PLAN_ROUND_MARKER = (flow: string, number: number) => `<!-- omi-flow:plan-round:${flowTag(flow)}:${number} -->`;
export const PLAN_MARKER = (flow: string, version: number) => `<!-- omi-flow:plan:${flowTag(flow)}:${version} -->`;
export const REPLY_MARKER = (key: string) => `<!-- omi-flow:reply:${key} -->`;
const firstLine = (body: string) => body.split("\n", 1)[0] ?? "";
/** Un comentario de OMI: su marcador está en la primera línea. */
export const isOmiBody = (body: string) => firstLine(body).trimStart().startsWith("<!-- omi-flow:");
export const hasMarker = (body: string, marker: string) => firstLine(body).trim() === marker;

/** Texto ajeno listo para publicar: secretos tapados, recortado y sin nada activo. */
export const publishable = (value: string, max = 1500): string => prose(clipText(redact(value), max));

const MAX_LISTED = 60;
/** La última línea de una lista que no entró entera: cuántos faltan y dónde están todos. El estado local del flujo (`omi/flow/<issue>.json` en el
 * directorio común de Git) guarda cada hallazgo, descartado y comentario de la ronda: lo que el comentario o el cuerpo del PR no listan no se pierde. */
export const moreInState = (left: number): string => `- … y ${left} más, en el estado local del flujo`;
/** El presupuesto de OMI para lo que publica en un comentario o en un cuerpo: queda debajo de los 65 536 caracteres que documenta GitHub. Es un límite propio de OMI, no un máximo garantizado por GitHub. */
export const GITHUB_TEXT_LIMIT = 60_000;
/** Qué lentes vieron algo. Ej.: ["security"] → «`security`»; dos o más → «lo vieron `consistency`, `quality`». */
const seenBy = (lenses: readonly string[]) => lenses.length > 1 ? `lo vieron ${lenses.map(code).join(", ")}` : code(lenses[0] ?? "?");
/** Un hallazgo como ítem de lista. Ej.: «- **medium** · `security` · `src/a.ts:12` — falta validar el input». Si el verificador le cambió
 * la severidad: «- **medium** (era `critical`: es una frase de los docs) · lo vieron `consistency`, `security` · …». */
export function findingLine(finding: Finding): string {
	const from = finding.comment ? `comentario de ${code(`@${finding.comment.author}`)}` : seenBy(lensesOf(finding)), place = where(finding);
	const change = finding.change ? ` (era ${code(finding.change.from)}: ${publishable(finding.change.why, 300)})` : "";
	return `- **${finding.severity}**${change} · ${from}${place ? ` · ${code(place)}` : ""} — ${publishable(finding.text)}`;
}
/** Lo que descartó el verificador, con el motivo. Ej.: «- **low** · `quality` · `src/a.ts:3` — texto · **descartado**: el archivo no existe». */
export function discardedLine(item: Discarded): string {
	const place = where(item);
	return `- **${item.severity}** · ${seenBy(item.lenses)}${place ? ` · ${code(place)}` : ""} — ${publishable(item.text, 300)} · **descartado**: ${publishable(item.reason, 300)}`;
}
/** Cuánto de lo descartado entra, como mucho, en el comentario de la ronda y en el cuerpo del PR: el mismo tope (hasta `MAX_LISTED`
 * ítems y estos caracteres) en los dos, así el cuerpo nunca muestra más de lo que muestra el comentario. */
export const DISCARDED_BUDGET = 8_000;
/** Lo descartado como lista, en a lo sumo `budget` caracteres (nunca más que `DISCARDED_BUDGET`); si no entra todo, la última dice cuánto falta. */
export const discardedList = (items: readonly Discarded[], budget = DISCARDED_BUDGET): string[] =>
	fit(items.map(discardedLine), Math.min(budget, DISCARDED_BUDGET), moreInState, MAX_LISTED);
/** Hasta `max` líneas que entran en `budget` caracteres, contando el salto de cada una. Si no entran todas, la última dice
 * cuántas quedaron afuera: `more(n)`, que siempre entra. Ej.: 200 hallazgos largos → los que entran y «- … y 170 más». */
export function fit(lines: readonly string[], budget: number, more: (left: number) => string, max = Number.POSITIVE_INFINITY): string[] {
	const kept: string[] = [];
	let used = 0;
	for (const [index, line] of lines.entries()) {
		const room = index === lines.length - 1 ? 0 : more(lines.length - index - 1).length + 1;
		if (kept.length >= max || used + line.length + 1 + room > budget) return [...kept, more(lines.length - index)];
		kept.push(line); used += line.length + 1;
	}
	return kept;
}
/** Cuántos hallazgos de la ronda ya verificada vio cada lente que dio resultado, también con cero: así se sabe que corrió. Uno que vieron varios cuenta en cada uno. Los comentarios de personas no
 * son de ningún lente. Ej.: «`consistency`: 0 hallazgos · `claude_review`: 2 hallazgos». undefined si la ronda no guardó qué lentes dieron resultado. */
export function lensTally(round: Pick<Round, "findings" | "reviewed">): string | undefined {
	const reviewed = round.reviewed ?? [], found = round.findings.filter((finding) => !finding.comment);
	if (!reviewed.length) return undefined;
	return reviewed.map((lens) => { const count = found.filter((finding) => lensesOf(finding).includes(lens)).length; return `${code(lens)}: ${count === 1 ? "1 hallazgo" : `${count} hallazgos`}`; }).join(" · ");
}
/** Los comentarios de personas que el verificador clasificó como que no piden nada (#151): no entran en la ronda. Ej.: 2 → «2 comentarios no
 * piden nada: no entran en la ronda.» */
export const unaskedLine = (count: number): string => count === 1 ? "1 comentario no pide nada: no entra en la ronda." : `${count} comentarios no piden nada: no entran en la ronda.`;
// El link lo arma OMI con el repo y el id del comentario: si el estado trae otra cosa, va sin link.
export const COMMENT_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues)\/\d+#[a-z_-]+\d+$/;
/** Un comentario que no entró, como ítem de lista: quién, dónde, un extracto corto y la clase que le dio el modelo, así un error se ve.
 * Ej.: «- `@maria` · [comentario](https://github.com/o/r/pull/7#issuecomment-9) · «Corregido en abc1234…» · **informa**». */
export const unaskedItem = (item: Unasked): string =>
	`- ${code(`@${item.author}`)} · ${COMMENT_URL.test(item.url) ? `[comentario](${item.url})` : "comentario"} · «${publishable(item.excerpt, 140)}» · **${item.class}**`;
/** Los comentarios que no entraron, en a lo sumo `budget` caracteres; si no entran todos, la última dice cuántos faltan. */
export const unaskedList = (items: readonly Unasked[], budget: number): string[] => fit(items.map(unaskedItem), budget, moreInState, MAX_LISTED);
/** Qué pasó con lo que el verificador no dio resultado, según lo que se le mandó: los hallazgos de los lentes van como los dieron y los
 * comentarios de personas entran sin clasificar. Sin hallazgos en la ronda, se dice lo de los lentes. */
export function unverifiedTail(round: Pick<Round, "findings">, short: boolean): string {
	const people = round.findings.some((finding) => finding.comment), lens = !people || round.findings.some((finding) => !finding.comment);
	const kept = short ? "los hallazgos van como los dieron los lentes" : "Los hallazgos van como los dieron los lentes, con repetidos y con su severidad original";
	const entered = "los comentarios de personas entraron sin clasificar";
	if (lens && people) return short ? `${kept} y ${entered}.` : `${kept}, y ${entered}.`;
	if (lens) return `${kept}.`;
	return short ? `${entered}.` : "Los comentarios de personas entraron sin clasificar: ante la duda, entran todos.";
}
const listed = (findings: readonly Finding[], budget: number): string[] => fit(findings.map(findingLine), budget, moreInState, MAX_LISTED);

/** Lo que el comentario de una ronda dice distinto según el step: quién corrige (`fixer`), qué pasa con lo que queda sin corregir en la última revisión (`last`) y la firma (`footer`). */
interface RoundWords { fixer: string; last: string; footer: string }
/** Lo que una ronda de `pr` y una de `plan` tienen para contar. */
type Reviewed = Pick<Round, "number" | "findings" | "missing" | "discarded" | "unasked" | "unverified" | "reviewed" | "notes">;

/** El cuerpo del comentario de una ronda: los hallazgos de todos los lentes (ya verificados: sin repetidos y con qué lentes los vieron) y de las
 * personas, lo que quedó anotado, lo que el verificador descartó, los comentarios que no piden nada (uno por línea) y los lentes sin resultado. Si el verificador no dio resultado, lo dice. */
function roundLines(round: Reviewed, max: number, words: RoundWords): string[] {
	// Cada lista tiene su parte de GITHUB_TEXT_LIMIT: 32 000 + 11 000 + 8 000 + 3 000 + 5 000 + 1 000 (las notas de los lentes de workflow) + 2 000 (los hallazgos por lente), más los títulos: el margen hasta el tope de GitHub lo cubre.
	const opening = round.findings.filter(opensRound), noted = round.findings.filter((finding) => !opensRound(finding)), last = round.number >= max, dropped = round.discarded ?? [], unasked = round.unasked ?? [];
	const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`, tally = lensTally(round);
	return [
		...(round.unverified ? [`**Sin verificar**: el verificador no dio resultado (${publishable(round.unverified, 300)}). ${unverifiedTail(round, false)}`, ""] : []),
		...(opening.length
			? [last ? `**${plural(opening.length, "hallazgo queda", "hallazgos quedan")} sin corregir**: ${words.last}`
				: `**${plural(opening.length, "hallazgo abre", "hallazgos abren")} ronda**: ${words.fixer} ${opening.length === 1 ? "lo corrige" : "los corrige"}.`, ...listed(opening, 32_000), ""]
			: ["No hay hallazgos que abran ronda.", ""]),
		...(noted.length ? ["**Anotados** (no abren ronda):", ...listed(noted, 11_000), ""] : []),
		...(dropped.length ? ["**Descartados por el verificador** (no abren ronda):", ...discardedList(dropped), ""] : []),
		...(unasked.length ? [`${unaskedLine(unasked.length)} Si alguno sí pedía algo, repetilo en un comentario nuevo y entra.`, ...unaskedList(unasked, 3_000), ""] : []),
		...(tally ? [`**Hallazgos por lente** (los de arriba, ya verificados): ${tally}.`, ""] : []),
		...(round.missing.length ? ["**Lentes sin resultado** (no frenan la revisión):", ...fit(round.missing.map((miss) => `- ${code(miss.lens)}: ${publishable(miss.reason, 300)}`), 5_000, moreInState), ""] : []),
		...(round.notes?.length ? ["**Notas de los lentes de workflow** (el resultado vale):", ...fit(round.notes.map((note) => `- ${code(note.lens)}: ${publishable(note.text, 300)}`), 1_000, moreInState), ""] : []),
		words.footer,
	];
}

/** El comentario de una ronda de `pr`. Con la última revisión no se corrige nada: lo que se mergea es lo que se revisó. */
export function roundComment(round: Round, max: number): string {
	return [
		ROUND_MARKER(round.number),
		`### Revisión de OMI Flow · ronda ${round.number} de ${max}`,
		`Commit revisado: ${code(round.commit.slice(0, 7))}.`, "",
		...roundLines(round, max, {
			fixer: "el Implementador", last: "es la última revisión y sólo anota, así lo que se mergea es lo que se revisó.",
			footer: "<sub>Revisión de OMI Flow, con los lentes de `pr`.</sub>",
		}),
	].join("\n");
}

/** Una hora como la guarda `PlanRound.readAt`: local y con su desfase respecto de UTC (ISO 8601). Ej.: las 19:30:05 en Buenos Aires → «2026-12-13T19:30:05-03:00». */
export function localIso(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0"), offset = -date.getTimezoneOffset(), minutes = Math.abs(offset);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
const READ_AT = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})(?:Z|([+-])(\d{2}):(\d{2}))$/;
/** `readAt` como lo lee una persona: la hora con segundos (dentro del mismo minuto se distingue qué quedó antes y qué después) y su desfase. Ej.: «2026-12-13T19:30:05-03:00» → «19:30:05 (UTC-3)»; «…+05:30» → «… (UTC+5:30)»;
 * sin desfase («Z» o «+00:00») → «… (UTC)». undefined si no es una hora válida (`isLocalIso`): lo que el estado guardó mal no se publica. */
export function readStamp(readAt: string | undefined): string | undefined {
	const found = readAt === undefined || !isLocalIso(readAt) ? null : READ_AT.exec(readAt);
	if (!found) return undefined;
	const [, time, sign, hours, minutes] = found;
	if (!sign || (Number(hours) === 0 && Number(minutes) === 0)) return `${time} (UTC)`;
	return `${time} (UTC${sign}${Number(hours)}${minutes === "00" ? "" : `:${minutes}`})`;
}

/** El comentario de una ronda de `plan` en el issue (#177): lo mismo que el de `pr`, sobre la versión del plan que se revisó. Con la última revisión no se corrige nada: el
 * Implementador recibe el plan como se revisó, con lo que quedó anotado. Con `readAt`, dice a qué hora terminó OMI de leer los comentarios de personas: el corte. Lo que llegó después no se leyó en esta revisión. Es la hora local de quien corre OMI y su desfase de UTC,
 * y el comentario puede ser público. */
export function planRoundComment(round: Pick<PlanRound, "number" | "version" | "readAt"> & Reviewed, max: number, flow: string): string {
	const stamp = readStamp(round.readAt);
	return [
		PLAN_ROUND_MARKER(flow, round.number),
		`### Revisión del plan de OMI Flow · ronda ${round.number} de ${max}`,
		`Plan revisado: ${code(`Plan v${round.version}`)}.`,
		...(stamp ? [`Comentarios leídos a las ${stamp}. Los que llegaron después no entraron en esta revisión: van en la próxima, si la hay.`] : []), "",
		...roundLines(round, max, {
			fixer: "el Planificador", last: "es la última revisión del plan y sólo anota: el Implementador recibe el plan como se revisó, con lo que quedó anotado.",
			footer: "<sub>Revisión de OMI Flow, con los lentes de `plan`.</sub>",
		}),
	].join("\n");
}

/** La respuesta a un comentario de una persona, con lo que se hizo. Ej.: «Corregido en `abc1234`.» o «No lo cambio porque …». */
export const replyBody = (finding: Finding, fixed: string | undefined): string => replyWith(finding, fixed && code(fixed.slice(0, 7)));
/** La respuesta a un comentario de una persona sobre un plan (#177). `version`: la versión que lo corrigió, si lo corrigió. Ej.: «Corregido en Plan v2.» o «No lo cambio porque …». */
export const planReplyBody = (finding: Finding, version: number | undefined): string => replyWith(finding, version === undefined ? undefined : `Plan v${version}`);
/** `fixed`: dónde se corrigió, ya listo para publicar. */
function replyWith(finding: Finding, fixed: string | undefined): string {
	const comment = finding.comment;
	if (!comment) throw new Error("Sólo se responde a un comentario de una persona");
	const note = finding.outcome?.note.trim().replace(/[.\s]+$/, "") ?? "";
	const said = finding.outcome?.fixed && fixed
		? `Corregido en ${fixed}.${note ? ` ${publishable(note)}.` : ""}`
		: note ? `No lo cambio porque ${publishable(note)}.` : "No lo cambio.";
	// El hilo de una línea del diff ya muestra a quién se responde; un comentario general, no.
	const quote = comment.kind === "line" ? [] : [`En respuesta a ${code(`@${comment.author}`)}: «${publishable(finding.text, 160)}»`, ""];
	return [REPLY_MARKER(comment.key), ...quote, said].join("\n");
}
