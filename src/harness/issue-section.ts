// Sección administrada del harness al final del cuerpo del issue. El pedido humano queda arriba,
// intacto byte a byte; la sección se reescribe entera y nunca se toca texto fuera de sus marcadores.
import type { Evidence, Workflow } from "./model.ts";
import { PHASE_LABELS } from "./phases.ts";
import { lensStatuses } from "./lenses.ts";
import { LENS_ADVICE, lensMarkdown, SHOWN } from "./lens-markdown.ts";
import { acceptedRisksOf } from "./security-blockers.ts";
import { fences } from "./fences.ts";
import { ACCEPTED_MARK, ACCEPTED_RISKS_NOTE, ACCEPTED_RISKS_TITLE, acceptedRiskLine, agreementLine, caseLines, cell, code, evidenceResult, LENSES, list, prose, recipeApproval, revising, ROUTES, text, TYPES } from "./markdown.ts";
import { STACK_STATUS, stackRows } from "./stack.ts";
export const SECTION_START = "<!-- omi:harness:start -->";
export const SECTION_END = "<!-- omi:harness:end -->";
// Lo que OMI agrega entre el pedido y la sección; se descuenta al leer el pedido.
const SEPARATOR = "\n\n";
// Sólo cuenta un marcador solo en su línea, desde la primera columna y fuera de un bloque de código: una
// mención en el pedido (en línea, entre backticks, indentada o dentro de una cerca ``` o ~~~) es texto humano.
// Una cerca sin cerrar no esconde marcadores: la sección que OMI agrega después de ella se sigue encontrando.
const MARKER_LINE = /^<!--\s*omi:harness:[^\n]*$/gm;
function markerLines(body: string): RegExpExecArray[] {
	const code = fences(body).filter((fence) => fence.closed);
	return [...body.matchAll(MARKER_LINE)].filter((match) => !code.some((fence) => match.index >= fence.contentStart && match.index < fence.contentEnd));
}

export interface IssueBody {
	/** El pedido: todo lo que no es la sección ni el separador que agregó OMI. */
	human: string;
	/** Texto antes del marcador de inicio (con el separador) y después del de cierre. */
	before: string; after: string;
	/** Contenido entre los marcadores, o null si el cuerpo todavía no tiene sección. */
	section: string | null;
}
export class IssueSectionError extends Error {
	constructor() { super("Los marcadores de la sección del harness en el issue están repetidos o rotos. No se adivina cuál es el pedido: dejá un solo par <!-- omi:harness:start --> / <!-- omi:harness:end --> (o borrá la sección entera) y reintentá."); this.name = "IssueSectionError"; }
}
export function parseIssueBody(body: string): IssueBody {
	const markers = markerLines(body);
	if (!markers.length) return { human: body, before: body, after: "", section: null };
	const line = (match: RegExpMatchArray) => match[0].replace(/\r$/, "");
	const [start, end] = markers;
	if (markers.length !== 2 || !start || !end || line(start) !== SECTION_START || line(end) !== SECTION_END) throw new IssueSectionError();
	const before = body.slice(0, start.index); const after = body.slice(end.index! + end[0].length);
	return { human: (before.endsWith(SEPARATOR) ? before.slice(0, -SEPARATOR.length) : before) + after, before, after, section: body.slice(start.index! + start[0].length, end.index) };
}
// Sin sección, se agrega al final; con sección, se reemplaza sólo lo que está entre los marcadores.
export function withIssueSection(body: string, parts: IssueBody, content: string): string {
	const block = `${SECTION_START}\n${content}\n${SECTION_END}`;
	return parts.section === null ? `${body}${SEPARATOR}${block}` : `${parts.before}${block}${parts.after}`;
}

// --- Presentación. Todo dato (modelo, receta, persona) pasa por text/code/cell: ninguna línea
// de contenido empieza en la primera columna, así que nunca puede imitar un marcador.
const MAX_ROWS = 40;
// Límite de GitHub para el cuerpo de un issue. La longitud UTF-16 nunca cuenta menos caracteres que GitHub.
export const ISSUE_BODY_LIMIT = 65536;
type Detail = "full" | "summary";
function stage(w: Workflow): string {
	const step = w.steps.find((s) => s.status === "active") ?? w.steps.find((s) => s.status === "pending");
	const detail = w.phase === "implement" && step ? ` (${step.id} de ${w.steps.length})` : "";
	const status = w.status === "paused" ? " · **Pausado**" : w.status === "waiting" ? ` · **En espera:** ${text(w.blockedReason || "intervención humana")}` : "";
	return `**Ruta:** ${w.recipe ? ROUTES[w.recipe.route] : "pendiente"} · **Etapa:** ${PHASE_LABELS[w.phase]}${detail}${status}`;
}
function recipe(w: Workflow): string[] {
	const r = w.recipe; if (!r) return [];
	const c = r.classification;
	return ["", `### Receta${revising(w) ? " (en revisión)" : ""}`, `- **Objetivo:** ${text(r.objective)}`, `- **Enfoque:** ${text(r.approach)}`,
		`- **Tipo:** ${TYPES[c.type]} · **Tamaño:** ${c.size === "small" ? "chico" : "grande"} · **Riesgo:** ${c.risk === "high" ? "alto" : "bajo"}`,
		...(c.riskAreas.length ? [`- **Áreas de riesgo:** ${c.riskAreas.map(text).join("; ")}`] : []),
		...(w.diagnosis ? [`- **Causa:** ${text(w.diagnosis.cause)}`] : []), ...(w.spec ? [`- **Por qué:** ${text(w.spec.why)}`] : []),
		...list("Alcance", r.scope), ...list("Fuera de alcance", r.outOfScope),
		...r.cases.flatMap(caseLines),
		...(r.lenses.length ? [`- **Lentes:** ${r.lenses.map((l) => LENSES[l]).join(", ")}`] : []),
		`- **Aprobación:** ${recipeApproval(w)}`];
}
function steps(w: Workflow): string[] {
	if (!w.steps.length) return [];
	const mark = { done: "✅", active: "▶️", pending: "⬜" };
	return ["", "### Pasos", ...w.steps.map((s) => `- ${mark[s.status]} **${text(s.id)}** ${text(s.title)}${s.commit ? ` · ${code(s.commit.slice(0, 7))}` : ""}`),
		...(w.spec?.playbook.length ? ["", "**Playbook humano**", ...w.spec.playbook.map((p, i) => `${i + 1}. ${text(p)}`)] : [])];
}
// Cada PR del stack con su número (link sólo si es un PR del repo del issue), base, pasos y estado.
function stack(w: Workflow): string[] {
	const rows = stackRows(w); if (!rows.length) return [];
	const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/\d+$/.exec(w.source.url)?.[1];
	const pr = (url: string | null, number: number | null) => url === null || number === null ? STACK_STATUS.planned : repo && url === `https://github.com/${repo}/pull/${number}` ? url : code(url);
	const below = (base: string) => { const r = rows.find((row) => row.branch === base); return !r ? "" : r.number === null ? ` (PR ${r.index + 1})` : ` (#${r.number})`; };
	return ["", "### Stack de PRs", ...rows.map((r) => [`- **PR ${r.index + 1} de ${r.total}**`, pr(r.url, r.number), `base ${code(r.base)}${below(r.base)}`, `pasos ${r.steps.map(text).join(", ")}`, ...(r.number === null ? [] : [STACK_STATUS[r.status]]), text(r.title)].join(" · "))];
}
function decisions(w: Workflow): string[] {
	const resolution = { pending: "pendiente", assumed: "asumida", answered: "respondida" };
	return w.inferences.length ? ["", "### Decisiones", ...w.inferences.map((i) => `- **${text(i.id)}** ${text(i.question)} → ${i.answer === null ? "_sin respuesta_" : text(i.answer)} _(${resolution[i.resolution]})_`)] : [];
}
function agreements(w: Workflow): string[] {
	const all = w.agreements ?? [];
	return all.length ? ["", "### Acuerdos del chat", ...all.map(agreementLine)] : [];
}
function evidence(w: Workflow, detail: Detail): string[] {
	// Último resultado por prueba: un intento viejo no se muestra como el estado actual. Resumida, sólo
	// la última de cada caso D (y de cada gate): sin el historial rojo/verde de los pasos.
	const latest = w.evidence.filter((e, i) => !w.evidence.slice(i + 1).some((n) => n.kind === e.kind && n.stepId === e.stepId && n.caseId === e.caseId && n.command === e.command))
		.filter((e) => detail === "full" || e.kind === "verification" || e.kind === "gate");
	if (!latest.length) return ["", "### Evidencia", "Sin pruebas ejecutadas todavía."];
	const label = (e: Evidence) => e.kind === "verification" ? text(e.caseId ?? "Verificación") : e.kind === "gate" ? `Gate ${code(e.command)}` : e.kind === "reproduction" ? "Reproducción" : `${text(e.stepId ?? "—")} · ${e.kind === "red" ? "rojo" : "verde"}`;
	const rows = latest.slice(-MAX_ROWS).map((e) => `| ${cell(label(e))} | ${evidenceResult(e)} | ${cell(text(e.head.slice(0, 7)))} |`);
	return ["", "### Evidencia", "| Caso | Resultado | HEAD |", "|---|---|---|", ...rows, ...(latest.length > MAX_ROWS ? ["", `_${latest.length - MAX_ROWS} pruebas anteriores en el estado local._`] : [])];
}
// Los mismos avisos que el PR draft (lens-markdown.ts): una línea por lente con el veredicto en palabras, siempre.
// Completa, hasta 3 hallazgos en una línea y el texto completo del resto en un <details>; resumida, el primero y
// cuántos faltan; mínima, sólo la línea de cada lente.
function lenses(w: Workflow, detail: Detail | "verdicts"): string[] {
	const statuses = lensStatuses(w);
	if (!statuses.length || (!w.reviews.length && !["verify", "pr", "done"].includes(w.phase))) return [];
	const full = detail === "full";
	const shown = lensMarkdown(statuses, { shown: full ? SHOWN : detail === "summary" ? 1 : 0, indent: "", acceptedMark: ACCEPTED_MARK,
		more: (n) => full ? `y ${n} más: el texto completo va abajo, en «Hallazgos de los lentes»` : `y ${n} hallazgos más en OMI` });
	return ["", "### Avisos de los lentes", `Los lentes ${LENS_ADVICE}`, ...shown.visible,
		...(full && shown.complete.length ? ["", "<details>", `<summary>Hallazgos de los lentes, texto completo (${shown.count})</summary>`, "", ...shown.complete, "", "</details>"] : [])];
}
// Lo que una persona aceptó va siempre, también en la variante mínima. Resumida, cada aceptación con su primer hallazgo.
function acceptedRisks(w: Workflow, detail: Detail | "verdicts"): string[] {
	const all = acceptedRisksOf(w); if (!all.length) return [];
	const findings = (f: string[]) => detail === "verdicts" ? [`  - _${f.length} hallazgos en OMI_`] : detail === "full" || f.length <= 1 ? f.map((x) => `  - ${prose(x)}`)
		: [`  - ${prose(f[0]!)}`, `  - _y ${f.length - 1} hallazgos más en OMI_`];
	return ["", `### ${ACCEPTED_RISKS_TITLE}`, ACCEPTED_RISKS_NOTE, ...all.flatMap((a) => [acceptedRiskLine(a), ...findings(a.findings)])];
}
const FOOTER = "<sub>Sección administrada por OMI: se reescribe entera y lo que se edite acá se pierde. El pedido es el texto de arriba.</sub>";
// /omi-progress no muestra todo (sólo el primer hallazgo de cada lente): lo completo queda en el estado del trabajo.
const detailNote = (w: Workflow) => `El detalle está en el PR draft y, completo, en el estado local de OMI (${code(`.git/omi/development/${w.source.number}.json`)}, en el clon donde corrió).`;
const header = (w: Workflow) => [`## Harness · #${w.source.number}`, stage(w)];
// El PR que validó el harness (mismo repo que el issue) queda como link; cualquier otro valor, como código.
function link(w: Workflow): string[] {
	if (w.publication.status !== "opened") return [];
	const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/\d+$/.exec(w.source.url)?.[1];
	const url = w.publication.url;
	return ["", `**PR draft:** ${repo && url === `https://github.com/${repo}/pull/${w.publication.number}` ? url : code(url)}`];
}
function render(w: Workflow, detail: Detail): string {
	const note = detail === "summary" ? ["", `> **Resumida** para entrar en el límite de 65.536 caracteres de GitHub: la evidencia muestra sólo la última prueba de cada caso y cada lente su primer hallazgo. ${detailNote(w)}`] : [];
	return [...header(w), ...note, ...recipe(w), ...steps(w), ...stack(w), ...decisions(w), ...agreements(w), ...evidence(w, detail), ...lenses(w, detail), ...acceptedRisks(w, detail), ...link(w), "", FOOTER].join("\n");
}
export function renderIssueSection(w: Workflow): string { return render(w, "full"); }
// De la más completa a la mínima. Cada una que resume lo dice; nada se corta en silencio.
export function issueSectionVariants(w: Workflow): string[] {
	const minimal = [...header(w), "", `La sección completa no entra en el cuerpo del issue (límite de 65.536 caracteres de GitHub): se omiten receta, pasos, decisiones, acuerdos, evidencia y hallazgos de los lentes. ${detailNote(w)}`, ...stack(w), ...lenses(w, "verdicts"), ...acceptedRisks(w, "verdicts"), ...link(w), "", FOOTER].join("\n");
	return [render(w, "full"), render(w, "summary"), minimal];
}
