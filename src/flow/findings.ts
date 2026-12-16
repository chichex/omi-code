// Hallazgos de las revisiones de `pr` (#143): un formato único para los lentes y para los comentarios de personas, qué abre una
// ronda, el tapado de secretos y cómo se lee la respuesta de un lente. Lógica pura: sin Git, GitHub ni Pi.
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Finding } from "./state.ts";

export const SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;
export type Severity = (typeof SEVERITIES)[number];
/** La fuente de un hallazgo que sale del comentario de una persona. */
export const PERSON = "persona";
export const isSeverity = (value: unknown): value is Severity => typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
/** Los lentes que vieron un hallazgo: los que juntó el verificador (#150) o, sin él, el suyo. Ej.: ["consistency", "quality"]. */
export const lensesOf = (finding: Pick<Finding, "source" | "lenses">): readonly string[] => finding.lenses?.length ? finding.lenses : [finding.source];

/** Un `low` se anota y no abre ronda. Todo lo demás sí, también `unknown` y el comentario de una persona, que no trae severidad
 * hasta que el Implementador la asigna. */
export const opensRound = (finding: Pick<Finding, "severity">): boolean => finding.severity !== "low";
/** Qué tan abajo está una severidad: 0 es la más alta. Primero cuenta si abre ronda y después el orden de `SEVERITIES`: un `unknown` (abre ronda)
 * queda por encima de un `low` (no), aunque el orden los ponga al revés. Es lo que mide «la más alta» del verificador y lo que ordena `numbered`, así el
 * tope de la ronda no deja afuera un `unknown` antes que un `low`. */
export const weight = (severity: Severity): number => (opensRound({ severity }) ? 0 : SEVERITIES.length) + SEVERITIES.indexOf(severity);

/** Le saca a un texto la marca «… (+N caracteres)» con la que se le avisa a un modelo que le llegó cortado (ver `cutMarked`, en lenses.ts): si la copia
 * en lo que devuelve, no es parte del texto que se publica. Ej.: «falta validar… (+120 caracteres)» → «falta validar». */
export const uncut = (value: string): string => value.replace(/(?:…\s*)?\(\+\d+ caracteres\)\s*$/, "").trimEnd();

// Tapar secretos va antes de cualquier otro tratamiento de un texto que se publica o se guarda: lo que escribe un lente, el
// Implementador o una persona puede traer un token pegado de un log.
// Los tokens con forma conocida: los de GitHub (también el de `gh`), los `sk-…` (Anthropic, OpenAI), los de AWS (`AKIA…`) y los
// de Slack (`xox…`), y lo que sigue a `Bearer`.
const KNOWN_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-(?:ant-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{8,})/g;
const BEARER = /\b(Bearer([ \t]+|[ \t]*\r?\n[ \t]*))([A-Za-z0-9._~+/=-]{8,})/gi;
// Y, por nombre, el valor de algo que se llama token, key, secret o password, sin importar mayúsculas: GH_TOKEN, api_key,
// «password», DB_PASSWORD. El nombre empieza en un borde: «monkey» no es una key.
const SECRET_NAME = "(?:[A-Za-z0-9]+[_-])*(?:token|key|secret|passw(?:or)?d|pwd)(?:[_-][A-Za-z0-9]+)*";
const SECRET_FIELD = `(?<![A-Za-z0-9_-])${SECRET_NAME}`;
// El cierre siempre está en la misma línea. Entre comillas simples, primero se prueba con escapes (código) y, si no hay cierre,
// con la barra literal (shell o YAML).
const QUOTED = String.raw`"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:(?:[^'\\\r\n]|\\[^\r\n])*'|[^'\r\n]*')`;
// «==» y «===» comparan, no asignan: `token == null` no tiene un valor que tapar.
const SEPARATOR = String.raw`["']?[ \t]*(?:=(?!=)|:)`;
const ASSIGNED = new RegExp(String.raw`(${SECRET_FIELD})(${SEPARATOR}[ \t]*)(${QUOTED}|[^\s"'\x60,;)]+)`, "gi");
const SECRET_ASSIGNMENT = new RegExp(`${SECRET_FIELD}${SEPARATOR}`, "i");
const FIELD_START = String.raw`^(?:export[ \t]+)?([A-Za-z_][\w-]*)[ \t]*`;
const NEXT_FIELD = new RegExp(String.raw`${FIELD_START}(=(?!=)|:(?=[ \t\r\n]|$))`, "i");
// Debajo de Bearer, un `:` sin espacio también puede ser el separador de una propiedad de código.
const BEARER_FIELD = new RegExp(`${FIELD_START}(?:=(?!=)|:)`, "i");
const BLOCK_MARK = String.raw`(?:#{1,6}|\x60{3,}|~{3,})(?=[ \t\r\n]|$)`;
const CONTINUED = new RegExp(String.raw`(${SECRET_FIELD}["']?[ \t]*=(?!=))([ \t]*\r?\n[ \t]*)(?!${BLOCK_MARK})(?:${QUOTED}|[^\s"']\S*)`, "gi");
/** Un valor suelto es un secreto si no parece una palabra ni código: «GH_TOKEN: queda en el log» es prosa, y
 * `key = finding.comment.key` o `key: Text(64)` son código; «password: hunter2», no. */
const credential = (value: string) => (value.length >= 16 || (value.length >= 6 && /[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/.test(value)))
	&& !/[()[\]]/.test(value) && !(value.length < 40 && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value));
export const HIDDEN = "[tapado]";
const restOfLine = (value: string, start: number) => {
	const newline = value.indexOf("\n", start);
	return value.slice(start, newline === -1 ? value.length : newline);
};

function redactContinued(value: string): string {
	const continued = new RegExp(CONTINUED);
	let result = "", end = 0;
	for (let match; (match = continued.exec(value));) {
		const prefix = match[1]!, start = match.index + prefix.length + match[2]!.length;
		const line = restOfLine(value, start), field = NEXT_FIELD.exec(line);
		// Sólo se reclasifican los campos con `=` y minúsculas. Si la línea contiene una asignación a un secreto, queda
		// disponible para que esa asignación se tape por su cuenta (también si tiene su propia continuación).
		if (field && (field[2] === ":" || /^[A-Z0-9_-]+$/.test(field[1]!) || SECRET_ASSIGNMENT.test(line))) {
			continued.lastIndex = start;
			continue;
		}
		result += value.slice(end, match.index) + prefix + HIDDEN;
		end = continued.lastIndex;
	}
	return result + value.slice(end);
}

/** Ej.: «GH_TOKEN=ghp_abc123…» → «GH_TOKEN=[tapado]»; «Authorization: Bearer abc…» → «Authorization: Bearer [tapado]». Un
 * `NOMBRE=valor` pegado (como en un .env o una línea de comando) o un valor entre comillas siempre se tapa; con espacios, sólo
 * si el valor parece una credencial. Un `=` al final de una línea con valor en la inmediatamente siguiente (aun con sangría)
 * cuenta como pegado: se tapan el salto y el valor, salvo ante una clave YAML, un encabezado o cerco de Markdown, o un campo
 * con `=` que esté en mayúsculas o contenga una asignación a un secreto. Para `Bearer` en dos líneas se conserva el salto y la sangría; el valor
 * tiene que parecer una credencial y no una asignación. */
export function redact(value: string): string {
	// Antes de KNOWN_TOKEN para tapar el valor entero de Bearer y no sólo un prefijo conocido.
	const tokens = value.replace(BEARER, (all, bearer: string, gap: string, secret: string, offset: number) => {
		if (gap.includes("\n")) {
			if (!credential(secret)) return all;
			const line = restOfLine(value, offset + bearer.length), assignment = SECRET_ASSIGNMENT.exec(line);
			// Una asignación a un secreto también puede empezar dentro del tramo que taparía Bearer.
			if (BEARER_FIELD.test(line) || (assignment && assignment.index < secret.length)) return all;
		}
		return `${bearer}${HIDDEN}`;
	}).replace(KNOWN_TOKEN, HIDDEN);
	return redactContinued(tokens).replace(ASSIGNED, (all, name: string, separator: string, secret: string) =>
		separator === "=" || /^["']/.test(secret) || credential(secret) ? `${name}${separator}${HIDDEN}` : all);
}

/** Una ruta relativa del repo, sin `..` ni controles: lo demás no se publica como ubicación. */
export function safePath(path: unknown): string | undefined {
	if (typeof path !== "string" || !path || path.length > 4096 || path.startsWith("/") || path.includes("\\") || /[\x00-\x1f\x7f]/.test(path)) return undefined;
	return path.split("/").some((part) => part === "" || part === "." || part === "..") ? undefined : path;
}
/** Ej.: «src/a.ts:12»; sin línea, sólo el archivo; sin archivo, undefined. Un hallazgo de `plan` se ubica con su paso o sección (`at`): «Paso 3». */
export const where = (finding: Pick<Finding, "path" | "line" | "at">): string | undefined => finding.at ? finding.at : finding.path ? (finding.line ? `${finding.path}:${finding.line}` : finding.path) : undefined;
/** El paso o la sección del plan que dice un modelo («Paso 3», «Tests»), en una línea, sin controles y con los secretos tapados. Lo que no es un texto, o queda vacío, no es una ubicación. */
export function placeOf(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const place = redact(value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim()).slice(0, 80).trim();
	return place || undefined;
}

// Literales escritos: un `map` sobre las severidades pierde el tipo estático de la unión.
const SeverityType = Type.Union([Type.Literal("critical"), Type.Literal("high"), Type.Literal("medium"), Type.Literal("low"), Type.Literal("unknown")]);
// Se valida cada hallazgo por separado: uno fuera de formato no tira los demás. Un texto largo se recorta, una ruta inválida queda
// sin ubicación y de una lista larga se toman los primeros 100.
const ItemSchema = Type.Object({ severity: SeverityType, text: Type.String({ minLength: 1, pattern: "\\S" }) });
const MAX_FROM_LENS = 100;
/** Lo que un lente dice de un hallazgo, ya con los secretos tapados; el id lo pone quien arma la ronda. */
export type RawFinding = Omit<Finding, "id" | "comment" | "outcome" | "replied" | "resolved">;
export type LensReply = { ok: true; findings: RawFinding[] } | { ok: false; reason: string };

/** El formato de respuesta que se le pide a un lente. */
export const REPLY_FORMAT = [
	"Respondé sólo con un JSON, sin texto antes ni después, con esta forma:",
	'{"findings":[{"severity":"critical|high|medium|low|unknown","text":"qué está mal y por qué, en castellano","path":"ruta relativa del archivo, o null","line":número de línea, o null}]}',
	'Sin hallazgos, {"findings":[]}. Hasta 20 hallazgos, los que más importan; uno por problema, con el archivo y la línea cuando se puedan ubicar.',
].join("\n");

/** El JSON de la respuesta de un modelo: pelado, en una cerca de código o entre llaves dentro de un texto. */
export function jsonOf(raw: string): unknown {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)?.[1];
	for (const candidate of [raw.trim(), fenced, raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)]) {
		if (!candidate) continue;
		try { return JSON.parse(candidate); } catch { /* el siguiente candidato */ }
	}
	return undefined;
}
/** Lee la respuesta de un lente. Una que no es JSON o no cumple el formato no vale: el lente se reintenta. Con `plan`, un hallazgo se ubica con `at` (el paso o la sección
 * del plan) en vez de `path` y `line`. */
export function parseLensReply(raw: string, lens: string, plan = false): LensReply {
	const body = jsonOf(raw);
	if (body === undefined) return { ok: false, reason: "la respuesta no es un JSON" };
	const list = typeof body === "object" && body !== null ? (body as { findings?: unknown }).findings : undefined;
	if (!Array.isArray(list)) return { ok: false, reason: "la respuesta no cumple el formato de hallazgos" };
	const valid = list.filter((item): item is Record<string, unknown> & { severity: Severity; text: string } => Value.Check(ItemSchema, item));
	// Si ninguno cumple, la respuesta no sirve y el lente se reintenta.
	if (list.length && !valid.length) return { ok: false, reason: "la respuesta no cumple el formato de hallazgos" };
	return { ok: true, findings: valid.slice(0, MAX_FROM_LENS).map((item) => {
		if (plan) { const at = placeOf(item.at); return { source: lens, severity: item.severity, text: redact(item.text).slice(0, 4000), ...(at ? { at } : {}) }; }
		const path = safePath(item.path), line = item.line;
		return { source: lens, severity: item.severity, text: redact(item.text).slice(0, 4000), ...(path ? { path, ...(typeof line === "number" && Number.isSafeInteger(line) && line >= 1 ? { line } : {}) } : {}) };
	}) };
}

/** Los hallazgos de una ronda, con id propio (h1, h2…) y en orden de gravedad. */
export function numbered(found: readonly RawFinding[], from = 0): Finding[] {
	const rank = (finding: RawFinding) => weight(finding.severity);
	return [...found].sort((a, b) => rank(a) - rank(b)).map((finding, index) => ({ ...finding, id: `h${from + index + 1}` }));
}
