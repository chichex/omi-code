// El verificador de la ronda de `pr` (#150): una llamada entre los lentes y la ronda que recibe los hallazgos de todos y el diff, junta
// los repetidos (anotando qué lentes los vieron), revisa la severidad de cada uno con SEVERITY_CRITERIA y descarta sólo lo que el
// material contradice, con el motivo. No suma hallazgos: cada uno que sale viene de uno que entró. Lo que no menciona, o no puede
// comprobar, queda como lo dieron los lentes. En la misma llamada clasifica los comentarios de personas que van a entrar en la ronda
// (#151): `pide`, `pregunta`, `informa` o `aprueba`; el que informa o aprueba no es un hallazgo. Lógica pura: qué se le pide, cómo se lee su respuesta y cómo se aplica; la llamada vive
// en tui/flow/lens-call.ts.
import { isSeverity, jsonOf, lensesOf, placeOf, redact, safePath, uncut, weight, type RawFinding, type Severity } from "./findings.ts";
import { isCommentClass, type Classified } from "./people.ts";
import type { Discarded, Finding } from "./state.ts";

/** El id del verificador: su fila de Perfiles es `pr · verificador` (clave `pr.verificador`). */
export const VERIFIER = "verificador";

/** Cuántos hallazgos de los lentes entran en la ronda, como mucho: son los más graves, y los que pasan de ahí quedan afuera (la ronda lo dice). */
export const MAX_VERIFIED = 150;
/** Cuánto de cada hallazgo se le muestra al verificador, en caracteres. */
export const VERIFIER_TEXT_MAX = 1500;

/** El formato de respuesta que se le pide al verificador. Sólo menciona lo que junta, cambia o descarta: así la respuesta no repite
 * hallazgos y no se corta por el tope de tokens. Los comentarios de personas, en cambio, van todos, cada uno con su clase. */
export const VERIFIER_REPLY_FORMAT = [
	"Respondé sólo con un JSON, sin texto antes ni después, con esta forma:",
	'{"findings":[{"from":["h1","h2"],"severity":"critical|high|medium|low|unknown","text":"el problema, una sola vez, en castellano","path":"ruta relativa del archivo, o null","line":número de línea, o null,"why":"sólo si cambiaste la severidad: por qué, en una frase"}],"discarded":[{"from":["h5"],"reason":"qué lo contradice, en una frase"}],"comments":[{"id":"c1","class":"pide|pregunta|informa|aprueba"}]}',
	"`from` son los ids de los hallazgos que recibiste: cada uno va en un solo ítem, de `findings` o de `discarded`. Un id que no recibiste, o repetido en otro ítem, invalida la respuesta.",
	"Mencioná sólo lo que juntás, cambiás o descartás: un hallazgo que no mencionás queda como lo dio su lente, así que no lo repitas. Con un solo `from`, `text`, `path` y `line` son opcionales y, si faltan, quedan los del lente; con varios `from`, `text` es obligatorio. Un cambio de severidad sin `why` no se aplica.",
	'Sin nada que juntar, cambiar ni descartar, {"findings":[],"discarded":[]}. Con hallazgos, la respuesta siempre lleva `findings` o `discarded` (vacíos si no hay qué decir), también cuando clasificás comentarios: sólo con `comments` no vale.',
	"`comments` va sólo si recibiste comentarios de personas, y con uno por cada comentario: su `id` (c1, c2…) y su clase. Sin comentarios, no lo pongas. Un comentario que no clasificás entra en la ronda como uno que pide algo.",
].join("\n");

/** El formato de respuesta del verificador de las rondas de `plan` (#177): igual al de `pr`, pero un hallazgo se ubica con el paso o la sección del plan (`at`) en vez de `path` y `line`. */
export const PLAN_VERIFIER_REPLY_FORMAT = VERIFIER_REPLY_FORMAT
	.replace('"path":"ruta relativa del archivo, o null","line":número de línea, o null,', '"at":"Paso 3, Tests o Decisiones, o null",')
	.replace("Con un solo `from`, `text`, `path` y `line` son opcionales", "Con un solo `from`, `text` y `at` son opcionales");

/** El formato de respuesta de la llamada que sólo clasifica comentarios de personas (#151): no hay hallazgos que verificar. */
export const CLASSIFIER_REPLY_FORMAT = [
	"Respondé sólo con un JSON, sin texto antes ni después, con esta forma:",
	'{"comments":[{"id":"c1","class":"pide"},{"id":"c2","class":"informa"},{"id":"c3","class":"aprueba"}]}',
	"Un objeto por cada comentario que recibiste, con su `id` (c1, c2…) y su `class`: `pide`, `pregunta`, `informa` o `aprueba`. Un comentario que no clasificás entra en la ronda como uno que pide algo.",
].join("\n");

/** Un hallazgo que el verificador deja: de cuáles de los que recibió sale (`from`), con su severidad y, si la cambió, por qué (`why`).
 * Sin `text`, `path` o `line` (sólo con un `from`), quedan los del lente. */
export interface Kept { from: string[]; severity: Severity; text?: string; path?: string; line?: number; at?: string; why?: string }
/** Uno que descarta, con el motivo. */
export interface Dropped { from: string[]; reason: string }
/** Lo que dijo el verificador. */
export interface Said { kept: Kept[]; dropped: Dropped[]; classes?: Classified[] }
export type VerifierReply = ({ ok: true } & Said) | { ok: false; reason: string };
/** Lo que queda de aplicar la respuesta: los hallazgos de la ronda (sin id: lo pone quien numera), lo descartado y cuántos ítems de la
 * respuesta tocaron algún hallazgo que existe. */
export interface Verdict { findings: RawFinding[]; discarded: Discarded[]; used: number }

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const ids = (value: unknown): string[] | undefined => Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && id !== "") ? [...new Set<string>(value)].slice(0, 200) : undefined;
/** Los ids que menciona un ítem, aunque el ítem esté mal formado y no valga: lo que se confunde de ronda o inventa también está ahí. */
const mentioned = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && id !== ""))].slice(0, 200) : [];

/** Qué tiene mal una respuesta con ítems, según los ids que recibió (`known`); undefined si está bien. Un id que no recibió o uno que ya está
 * en otro ítem la invalidan: o se confundió de ronda o inventa, y lo que dice de un hallazgo (su texto, un motivo) quedaría aplicado a otro. Se
 * miran los ids de todos los ítems, también los que no valen por su formato (sin `reason`, con una severidad que no existe): `ids` es lo que
 * menciona cada ítem, uno por ítem. */
function badIds(items: readonly (readonly string[])[], known: ReadonlySet<string>): string | undefined {
	const all = items.flat();
	if (!all.length) return undefined;
	if (!all.some((id) => known.has(id))) return "ningún ítem corresponde a un hallazgo que recibió";
	const invented = all.find((id) => !known.has(id));
	if (invented !== undefined) return `un ítem menciona ${invented}, que no recibió`;
	const seen = new Set<string>();
	for (const id of all) { if (seen.has(id)) return `${id} está en más de un ítem`; seen.add(id); }
	return undefined;
}

/** Lee la respuesta del verificador. Un ítem fuera de formato se descarta sin tirar los demás (sus hallazgos quedan como vinieron);
 * una respuesta que no es un JSON, que no trae ni `findings` ni `discarded`, o con ítems pero ninguno válido, no vale: el verificador se
 * reintenta. Con `known` (los ids que recibió; vacío en la llamada que sólo clasifica) vale menos todavía: si recibió hallazgos, tiene que
 * traer `findings` o `discarded` (con sólo `comments` no verificó nada), y un ítem con un id que no recibió, o que ya está en otro ítem
 * (en `findings` o en `discarded`), la invalida. Los comentarios de personas (`comments`) se leen aparte (#151): uno mal formado, o con una
 * clase que no existe, no invalida lo que dijo de los hallazgos ni lo hace válido; su clase queda en `null` y el comentario entra en la ronda. */
export function parseVerifierReply(raw: string, known?: ReadonlySet<string>): VerifierReply {
	const body = jsonOf(raw);
	if (body === undefined) return { ok: false, reason: "la respuesta no es un JSON" };
	const fields = typeof body === "object" && body !== null ? body as { findings?: unknown; discarded?: unknown; comments?: unknown } : {};
	if (!Array.isArray(fields.findings) && !Array.isArray(fields.discarded) && !Array.isArray(fields.comments)) return { ok: false, reason: "la respuesta no cumple el formato del verificador" };
	// Si la llamada mandó hallazgos, una respuesta con sólo `comments` los deja como los dieron los lentes, con repetidos, y sin decir que no se verificó.
	if (known?.size && !Array.isArray(fields.findings) && !Array.isArray(fields.discarded)) return { ok: false, reason: "la respuesta no trae findings ni discarded: recibió hallazgos que verificar" };
	const kept: Kept[] = [], dropped: Dropped[] = [], classes: Classified[] = [], claimed: string[][] = [];
	const listed = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value : []).filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
	for (const item of listed(fields.findings)) {
		claimed.push(mentioned(item.from));
		const from = ids(item.from);
		if (!from || !isSeverity(item.severity)) continue;
		// Con varios `from` el texto es lo que junta: sin él no hay qué publicar. Con uno, sin texto queda el del lente.
		if (from.length > 1 && !text(item.text)) continue;
		const path = safePath(item.path), line = item.line, at = placeOf(item.at);
		kept.push({
			from, severity: item.severity, ...(text(item.text) ? { text: item.text } : {}), ...(path ? { path } : {}), ...(at ? { at } : {}),
			...(typeof line === "number" && Number.isSafeInteger(line) && line >= 1 ? { line } : {}), ...(text(item.why) ? { why: item.why } : {}),
		});
	}
	for (const item of listed(fields.discarded)) {
		claimed.push(mentioned(item.from));
		const from = ids(item.from);
		if (from && text(item.reason)) dropped.push({ from, reason: item.reason });
	}
	// Con ítems pero ninguno válido, la respuesta no sirve. Lo que dice de los comentarios no cuenta acá: va aparte.
	const given = (Array.isArray(fields.findings) ? fields.findings.length : 0) + (Array.isArray(fields.discarded) ? fields.discarded.length : 0);
	if (given > 0 && !kept.length && !dropped.length) return { ok: false, reason: "la respuesta no cumple el formato del verificador" };
	// Ids que no recibió o repetidos: no vale aunque haya clasificado comentarios.
	const wrong = known && badIds(claimed, known);
	if (wrong) return { ok: false, reason: wrong };
	// Un comentario sin id se ignora; uno con una clase que no es una de las cuatro queda con `null`: no se clasificó y entra en la ronda.
	for (const item of listed(fields.comments)) if (text(item.id)) classes.push({ id: item.id, class: isCommentClass(item.class) ? item.class : null });
	return { ok: true, kept, dropped, ...(classes.length ? { classes } : {}) };
}

/** La más alta de las severidades de `findings` (ver `weight`: la que abre ronda antes que la que no). */
const worst = (findings: readonly Finding[]): Severity => findings.reduce<Severity>((top, finding) => weight(finding.severity) < weight(top) ? finding.severity : top, findings[0]!.severity);
/** Hasta 20 lentes, sin repetir, en el orden en que aparecen. */
const seenBy = (findings: readonly Finding[]): string[] => [...new Set(findings.flatMap(lensesOf))].slice(0, 20);

/** Aplica lo que dijo el verificador sobre los hallazgos que recibió. Nunca suma: cada ítem consume hallazgos de `input` (los ids
 * que no existen o que ya se usaron no cuentan, y uno que está en `findings` y en `discarded` se queda en `findings`). Lo que no
 * menciona queda tal cual. Un cambio de severidad sin motivo no se aplica: queda la más alta de las que traían los lentes (la que abre ronda
 * antes que la que no: un `unknown` y un `low` juntos son `unknown`).
 * Ej.: h1 (security, critical) y h2 (consistency, medium) juntos como medium, con motivo → un hallazgo visto por `security` y
 * `consistency`, medium, con la severidad que traía (critical) y el motivo del cambio. */
export function applyVerdict(input: readonly Finding[], reply: Said): Verdict {
	const byId = new Map(input.map((finding) => [finding.id, finding])), used = new Set<string>();
	const take = (from: readonly string[]): Finding[] => from.flatMap((id) => {
		const finding = byId.get(id);
		if (!finding || used.has(id)) return [];
		used.add(id);
		return [finding];
	});
	const findings: RawFinding[] = [], discarded: Discarded[] = [];
	let touched = 0;
	for (const item of reply.kept) {
		const mine = take(item.from);
		if (!mine.length) continue;
		touched++;
		const lenses = seenBy(mine), was = worst(mine), lead = mine.find((finding) => finding.path ?? finding.at) ?? mine[0]!;
		// Al verificador sólo le llegó el principio de cada texto: si el del lente era más largo y es el único, no lo reemplaza.
		// Con la marca de corte que le pusimos copiada al final, el texto del verificador no la publica (ver `cutMarked`).
		const said = item.text === undefined ? undefined : uncut(item.text) || undefined;
		const own = mine.length === 1 && (mine[0]!.text.length > VERIFIER_TEXT_MAX || !said) ? mine[0]!.text : said ?? lead.text;
		const reason = item.severity !== was ? item.why?.trim() : undefined, severity = item.severity !== was && !reason ? was : item.severity;
		// La línea del lente se conserva si el verificador repite su archivo sin línea; con otro archivo, no.
		const path = item.path ?? lead.path, line = item.line ?? (path === lead.path ? lead.line : undefined), at = item.at ?? lead.at;
		findings.push({
			source: lenses[0]!, lenses, severity, text: redact(own.trim()).slice(0, 4000),
			...(path ? { path, ...(line ? { line } : {}) } : {}), ...(at ? { at } : {}),
			...(severity !== was && reason ? { change: { from: was, why: redact(reason).slice(0, 500) } } : {}),
		});
	}
	for (const item of reply.dropped) {
		const mine = take(item.from);
		if (!mine.length) continue;
		touched++;
		const lead = [...mine].sort((a, b) => weight(a.severity) - weight(b.severity))[0]!;
		discarded.push({ lenses: seenBy(mine), severity: lead.severity, text: lead.text, ...(lead.path ? { path: lead.path, ...(lead.line ? { line: lead.line } : {}) } : {}), ...(lead.at ? { at: lead.at } : {}), reason: redact(item.reason.trim()).slice(0, 500) });
	}
	for (const finding of input) {
		if (used.has(finding.id)) continue;
		const { id: _id, comment: _comment, outcome: _outcome, replied: _replied, resolved: _resolved, ...raw } = finding;
		findings.push(raw);
	}
	return { findings, discarded, used: touched };
}
