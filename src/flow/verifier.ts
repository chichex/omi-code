// El verificador de la ronda de `pr` (#150): una llamada entre los lentes y la ronda que recibe los hallazgos de todos y el diff, junta
// los repetidos (anotando qué lentes los vieron), revisa la severidad de cada uno con SEVERITY_CRITERIA y descarta lo que no puede
// sostener, con el motivo. No suma hallazgos: cada uno que sale viene de uno que entró. Lo que no menciona queda como lo dieron los
// lentes. Lógica pura: qué se le pide, cómo se lee su respuesta y cómo se aplica; la llamada vive en tui/flow/lens-call.ts.
import { isSeverity, jsonOf, lensesOf, redact, safePath, SEVERITIES, type RawFinding, type Severity } from "./findings.ts";
import type { Discarded, Finding } from "./state.ts";

/** El id del verificador: su fila de Perfiles es `pr · verificador` (clave `pr.verificador`). */
export const VERIFIER = "verificador";

/** Cuántos hallazgos de los lentes entran en la ronda, como mucho: son los más graves, y los que pasan de ahí se dejan. */
export const MAX_VERIFIED = 150;
/** Cuánto de cada hallazgo se le muestra al verificador, en caracteres. */
export const VERIFIER_TEXT_MAX = 1500;

/** El formato de respuesta que se le pide al verificador. */
export const VERIFIER_REPLY_FORMAT = [
	"Respondé sólo con un JSON, sin texto antes ni después, con esta forma:",
	'{"findings":[{"from":["h1","h2"],"severity":"critical|high|medium|low|unknown","text":"el problema, una sola vez, en castellano","path":"ruta relativa del archivo, o null","line":número de línea, o null,"why":"sólo si cambiaste la severidad: por qué, en una frase"}],"discarded":[{"from":["h5"],"reason":"por qué no se sostiene, en una frase"}]}',
	"`from` son los ids de los hallazgos que recibiste: cada uno va en un solo ítem, de `findings` o de `discarded`. Un hallazgo que no mencionás queda como lo dio su lente. Sin hallazgos que verificar, {\"findings\":[],\"discarded\":[]}.",
].join("\n");

/** Un hallazgo que el verificador deja: de cuáles de los que recibió sale (`from`), con su severidad y, si la cambió, por qué (`why`). */
export interface Kept { from: string[]; severity: Severity; text: string; path?: string; line?: number; why?: string }
/** Uno que descarta, con el motivo. */
export interface Dropped { from: string[]; reason: string }
/** Lo que dijo el verificador. */
export interface Said { kept: Kept[]; dropped: Dropped[] }
export type VerifierReply = ({ ok: true } & Said) | { ok: false; reason: string };
/** Lo que queda de aplicar la respuesta: los hallazgos de la ronda (sin id: lo pone quien numera) y lo descartado. */
export interface Verdict { findings: RawFinding[]; discarded: Discarded[] }

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const ids = (value: unknown): string[] | undefined => Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && id !== "") ? value.slice(0, 200) : undefined;

/** Lee la respuesta del verificador. Un ítem fuera de formato se descarta sin tirar los demás; una respuesta que no es un JSON o
 * que no trae ni `findings` ni `discarded` no vale: el verificador se reintenta. */
export function parseVerifierReply(raw: string): VerifierReply {
	const body = jsonOf(raw);
	if (body === undefined) return { ok: false, reason: "la respuesta no es un JSON" };
	const fields = typeof body === "object" && body !== null ? body as { findings?: unknown; discarded?: unknown } : {};
	if (!Array.isArray(fields.findings) && !Array.isArray(fields.discarded)) return { ok: false, reason: "la respuesta no cumple el formato del verificador" };
	const kept: Kept[] = [], dropped: Dropped[] = [];
	const listed = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value : []).filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
	for (const item of listed(fields.findings)) {
		const from = ids(item.from);
		if (!from || !isSeverity(item.severity) || !text(item.text)) continue;
		const path = safePath(item.path), line = item.line;
		kept.push({ from, severity: item.severity, text: item.text, ...(path ? { path, ...(typeof line === "number" && Number.isSafeInteger(line) && line >= 1 ? { line } : {}) } : {}), ...(text(item.why) ? { why: item.why } : {}) });
	}
	for (const item of listed(fields.discarded)) {
		const from = ids(item.from);
		if (from && text(item.reason)) dropped.push({ from, reason: item.reason });
	}
	// Con ítems pero ninguno válido, la respuesta no sirve.
	const given = (Array.isArray(fields.findings) ? fields.findings.length : 0) + (Array.isArray(fields.discarded) ? fields.discarded.length : 0);
	if (given > 0 && !kept.length && !dropped.length) return { ok: false, reason: "la respuesta no cumple el formato del verificador" };
	return { ok: true, kept, dropped };
}

const rank = (severity: Severity) => SEVERITIES.indexOf(severity);
const worst = (findings: readonly Finding[]): Severity => findings.reduce<Severity>((top, finding) => rank(finding.severity) < rank(top) ? finding.severity : top, findings[0]!.severity);
/** Hasta 20 lentes, sin repetir, en el orden en que aparecen. */
const seenBy = (findings: readonly Finding[]): string[] => [...new Set(findings.flatMap(lensesOf))].slice(0, 20);

/** Aplica lo que dijo el verificador sobre los hallazgos que recibió. Nunca suma: cada ítem consume hallazgos de `input` (los ids
 * que no existen o que ya se usaron no cuentan, y uno que está en `findings` y en `discarded` se queda en `findings`). Lo que no
 * menciona queda tal cual. Ej.: h1 (security, critical) y h2 (consistency, medium) juntos como medium → un hallazgo visto por
 * `security` y `consistency`, con la severidad que traía (critical) y el motivo del cambio. */
export function applyVerdict(input: readonly Finding[], reply: Said): Verdict {
	const byId = new Map(input.map((finding) => [finding.id, finding])), used = new Set<string>();
	const take = (from: readonly string[]): Finding[] => from.flatMap((id) => {
		const finding = byId.get(id);
		if (!finding || used.has(id)) return [];
		used.add(id);
		return [finding];
	});
	const findings: RawFinding[] = [], discarded: Discarded[] = [];
	for (const item of reply.kept) {
		const mine = take(item.from);
		if (!mine.length) continue;
		const lenses = seenBy(mine), was = worst(mine), lead = mine.find((finding) => finding.path) ?? mine[0]!;
		const path = item.path ?? lead.path, line = item.path ? item.line : lead.line;
		findings.push({
			source: lenses[0]!, lenses, severity: item.severity, text: redact(item.text.trim()).slice(0, 4000),
			...(path ? { path, ...(line ? { line } : {}) } : {}),
			...(item.severity !== was ? { change: { from: was, why: redact(item.why?.trim() || "el verificador no dijo por qué").slice(0, 500) } } : {}),
		});
	}
	for (const item of reply.dropped) {
		const mine = take(item.from);
		if (!mine.length) continue;
		const lead = [...mine].sort((a, b) => rank(a.severity) - rank(b.severity))[0]!;
		discarded.push({ lenses: seenBy(mine), severity: lead.severity, text: lead.text, ...(lead.path ? { path: lead.path, ...(lead.line ? { line: lead.line } : {}) } : {}), reason: redact(item.reason.trim()).slice(0, 500) });
	}
	for (const finding of input) {
		if (used.has(finding.id)) continue;
		const { id: _id, comment: _comment, outcome: _outcome, replied: _replied, resolved: _resolved, ...raw } = finding;
		findings.push(raw);
	}
	return { findings, discarded };
}
