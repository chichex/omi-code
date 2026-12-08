// Markdown seguro para GitHub, compartido por la sección del issue y el cuerpo del PR draft. Todo dato
// (modelo, receta, comandos, persona) pasa por text, code, cell o codeBlock: en GitHub nada queda activo.
import type { AcceptedRisk, Agreement, Evidence, Lens, Recipe, Workflow } from "./model.ts";
import { PHASE_LABELS } from "./phases.ts";
import { expectedFailure, isApproved } from "./state.ts";
import { code, codeBlock, text } from "../flow/markdown.ts";

// Los escapes genéricos viven en flow/markdown.ts desde la Fase 1 de #133; se reexportan para el harness viejo.
export { code, codeBlock, cell, prose, text } from "../flow/markdown.ts";

export const TYPES = { add: "Nueva capacidad", fix: "Corrección", improve: "Mejora", chore: "Mantenimiento" };
export const ROUTES = { direct: "Directa", diagnostic: "Diagnóstico", spec: "Con spec" };
export const LENSES: Record<Lens, string> = { quality: "Calidad", reliability: "Confiabilidad", security: "Seguridad", compliance: "Cumplimiento", resilience: "Resiliencia", refuter: "Refutador" };
export const list = (label: string, values: string[]) => values.length ? [`- **${label}:**`, ...values.map((v) => `  - ${text(v)}`)] : [];
// Un caso D de la receta; un comando multilínea va en un bloque con una cerca más larga.
export const caseLines = (d: Recipe["cases"][number]): string[] => d.command.includes("\n") ? [`- **${text(d.id)}** ${text(d.description)}`, ...codeBlock(d.command)] : [`- **${text(d.id)}** ${code(d.command)} · ${text(d.description)}`];
export const agreementLine = (a: Agreement): string => `- «${text(a.quote)}» → ${text(a.summary)} _(${PHASE_LABELS[a.phase]}${a.replan ? "; rehízo la receta" : ""})_`;
export const VERDICTS = { pass: "✅ pass", fail: "❌ fail", unknown: "⚠️ unknown", "not-run": "sin correr" };
/** Un lente que aprobó limpio el contenido de partida de una corrección liviana y no se repitió. */
export const CARRIED = " · revisado antes de la corrección liviana";
/** El veredicto visible: un unknown sin resultado (conexión, plazo, formato) no se confunde con uno que juzgó el lente. */
export const verdictLabel = (verdict: keyof typeof VERDICTS, noResult: boolean | undefined): string => `${VERDICTS[verdict]}${noResult ? " · sin resultado" : ""}`;
// Riesgos de seguridad que una persona aceptó desde la TUI: van aparte y cada lente lo marca.
export const ACCEPTED_RISKS_TITLE = "Riesgos aceptados por una persona";
export const ACCEPTED_RISKS_NOTE = "Hallazgos de seguridad que bloqueaban Verificar y una persona aceptó con `/omi-work accept-risk` desde la TUI de OMI. Valen para ese contenido. Si cambia, el mismo hallazgo en archivos sin cambios queda como aviso, salvo un secreto o una exfiltración; esos, un archivo cambiado o un retry hacen que seguridad lo vuelva a evaluar, y la persona lo acepta otra vez si sigue.";
export const ACCEPTED_MARK = " · riesgo aceptado por una persona";
export const acceptedRiskLine = (a: AcceptedRisk): string => `- **Contenido ${code(a.fingerprint.slice(0, 12))}** · ${text(a.at)} · **Motivo:** ${text(a.reason)}`;
export function evidenceResult(e: Evidence): string {
	if (e.outcome === "interrupted") return "⚠️ interrumpido";
	if (e.outcome === "passed") return `✅ exit ${e.exitCode}`;
	return e.kind === "red" && expectedFailure(e) ? `🔴 exit ${e.exitCode} · rojo esperado` : `❌ exit ${e.exitCode ?? "—"}`;
}
// Un acuerdo del chat que cambió el alcance con receta ya armada la deja en revisión hasta el nuevo sí.
export const revising = (w: Workflow) => !isApproved(w) && (w.agreements ?? []).some((a) => a.replan && !["explore", "decide"].includes(a.phase));
export function recipeApproval(w: Workflow): string {
	if (w.approval && isApproved(w)) return w.approval.by === "foundations" ? "aprobada por Foundations (receta: auto), sin revisión humana" : "aprobada por la persona en OMI";
	return revising(w) ? "en revisión: un acuerdo del chat cambió el alcance; la receta se rehace y se vuelve a aprobar" : "pendiente";
}
