// El texto del plan (#133, Fase 5): «Plan vN · M pasos» como lo publica OMI Flow en el cuerpo del issue (su sección) y en el comentario de cada versión, y como lo leen
// los modelos (los lentes, el verificador y el Implementador). Todo dato (lo que escribió el Planificador y lo que dijo una persona) ya viene con los secretos tapados y pasa
// por markdown.ts: en GitHub nada queda activo. Lógica pura y hoja: la usa la sección del issue (issue-section.ts), así que no importa nada que la importe a ella.
import { code, prose } from "./markdown.ts";
import { COMMENT_URL, fit, moreInState, PLAN_MARKER, publishable } from "./review-comment.ts";
import type { PlanItem, PlanVersion } from "./state.ts";

/** Cuánto mide el plan, como mucho, publicado: «Pasos», «Tests» y «Decisiones» con su título. Un plan que pasa esto no se acepta ni se trunca: el Planificador lo reescribe. */
export const PLAN_MAX = 20_000;
/** Lo que hace falta de una versión para escribirla. */
export type PlanBody = Pick<PlanVersion, "number" | "steps" | "tests" | "decisions">;

/** Ej.: «Plan v2 · 5 pasos». */
export const planTitle = (plan: Pick<PlanBody, "number" | "steps">): string => `Plan v${plan.number} · ${plan.steps.length} ${plan.steps.length === 1 ? "paso" : "pasos"}`;

/** Un paso o un test. Ej.: «`src/flow/plan.ts`: el prompt del Planificador». Sin archivos, sólo el texto. */
const item = (entry: PlanItem): string => `${entry.files.length ? `${entry.files.map(code).join(", ")}: ` : ""}${prose(entry.text)}`;
/** «Pasos», «Tests» y, si el Planificador decidió algo solo, «Decisiones». */
export const planBody = (plan: Omit<PlanBody, "number">): string[] => [
	"**Pasos**", ...plan.steps.map((step, index) => `${index + 1}. ${item(step)}`), "",
	"**Tests**", ...plan.tests.map((test) => `- ${item(test)}`),
	...(plan.decisions.length ? ["", "**Decisiones**", ...plan.decisions.map((decision) => `- ${prose(decision)}`)] : []),
];
/** El plan con su título, como va en el cuerpo del issue. Ej.: «### Plan v2 · 5 pasos» y lo que sigue. */
export const planMarkdown = (plan: PlanBody): string => [`### ${planTitle(plan)}`, "", ...planBody(plan)].join("\n");

/** El plan como lo leen los modelos, sin escapes de Markdown: «Paso 3.» y «Tests», los nombres con los que un lente ubica un hallazgo. */
export function planPlain(plan: PlanBody): string {
	const line = (entry: PlanItem) => `${entry.files.length ? `[${entry.files.join(", ")}] ` : ""}${entry.text}`;
	return [
		planTitle(plan), "",
		"Pasos", ...plan.steps.map((step, index) => `Paso ${index + 1}. ${line(step)}`), "",
		"Tests", ...plan.tests.map((test) => `- ${line(test)}`),
		...(plan.decisions.length ? ["", "Decisiones", ...plan.decisions.map((decision) => `- ${decision}`)] : []),
	].join("\n");
}

/** Lo que la sección de OMI del issue dice del plan: la versión entera o, si no entró en el cuerpo (`link`), el link a su comentario. El link lo arma OMI: uno que no
 * tiene la forma de un comentario de GitHub va sin link. */
export function planSection(plan: PlanVersion): string[] {
	if (!plan.link) return planMarkdown(plan).split("\n");
	const url = plan.comment && COMMENT_URL.test(plan.comment.url) ? plan.comment.url : undefined;
	return [`### ${planTitle(plan)}`, url ? `El plan entero está en [este comentario](${url}): no entra en el cuerpo del issue.` : "El plan entero está en su comentario del issue: no entra en el cuerpo."];
}

/** El comentario «Plan vN» del issue, con el plan entero. Desde la v2 dice qué cambió y qué hallazgo o comentario lo motivó. Su marcador va en la primera línea: OMI lo busca
 * antes de publicar (un corte no duplica) y nunca lo cuenta como el comentario de una persona. */
export function planComment(plan: PlanVersion, flow: string): string {
	const { change } = plan;
	return [
		PLAN_MARKER(flow, plan.number),
		change ? `### Plan v${plan.number} · ${publishable(change.summary, 300)}` : `### ${planTitle(plan)}`, "",
		...(change ? ["**Qué cambió**", ...fit(change.notes.map((note) => `- ${code(note.from)}: ${publishable(note.text, 600)}`), 8_000, moreInState), "", `**${planTitle(plan)}**`, ""] : []),
		...planBody(plan), "",
		"<sub>Plan de OMI Flow. El estado local del flujo guarda cada versión; la sección de OMI del issue muestra la vigente.</sub>",
	].join("\n");
}
