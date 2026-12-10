// Cuerpo del PR draft que abre OMI Flow: presentación pura del estado, sin Git ni GitHub. Todo dato del modelo, de un
// comando o de la persona pasa por flow/markdown.ts: en GitHub nada queda activo. La salida de los gates no entra: nadie
// la revisa antes de publicar y puede traer credenciales. Con las rondas de revisión de `pr` (#143), el cuerpo las suma.
import { opensRound } from "./findings.ts";
import { cell, code, prose, text } from "./markdown.ts";
import { findingLine, publishable } from "./review-comment.ts";
import type { Finding, FlowState, GateRun, Round } from "./state.ts";

export const PR_MARKER = "<!-- omi-flow:pr -->";
const RESULT: Record<GateRun["outcome"], string> = { passed: "✅ pasa", failed: "❌ falla", interrupted: "⚠️ cortado" };
const defang = (body: string) => body.replace(/<!--(\s*omi-flow:)/g, "&lt;!--$1");

function gates(state: FlowState): string[] {
	if (!state.gates.length) return ["Sin gates en `.omi/flow.json`: OMI no corrió nada antes de abrir el PR."];
	const red = new Set(state.baseline.filter((run) => run.outcome !== "passed").map((run) => run.command));
	return ["| Comando | Resultado |", "|---|---|", ...state.gates.map((run) => `| ${cell(code(run.command))} | ${RESULT[run.outcome]}${red.has(run.command) ? " · estaba en rojo en origin/main" : ""} |`)];
}

/** Lo que se hizo con un hallazgo. Ej.: « → corregido en `abc1234`», « → anotado», « → no se cambia: ya se valida arriba». */
function result(finding: Finding, fix: Round["fix"]): string {
	const outcome = finding.outcome;
	if (!outcome) return opensRound(finding) ? " → sin corregir" : " → anotado";
	if (outcome.fixed && fix) return ` → corregido en ${code(fix.sha.slice(0, 7))}`;
	return ` → no se cambia${outcome.note.trim() ? `: ${publishable(outcome.note, 300)}` : ""}`;
}
function rounds(state: FlowState): string[] {
	const all = state.rounds ?? [];
	if (!all.length) return [];
	return ["", "## Revisión", "Las rondas de los lentes de `pr` y lo que se hizo con cada hallazgo.", ...all.flatMap((round) => [
		"", `### Ronda ${round.number} · ${code(round.commit.slice(0, 7))}${round.skipped ? " · la persona la salteó" : ""}`,
		...(round.findings.length ? round.findings.map((finding) => `${findingLine(finding)}${result(finding, round.fix)}`) : [round.skipped ? "Sin revisar." : "Sin hallazgos."]),
		...(round.missing.length ? [`Lentes sin resultado: ${round.missing.map((miss) => code(miss.lens)).join(", ")}.`] : []),
		...(round.fix ? [`Corrección: ${code(round.fix.sha.slice(0, 7))} ${text(round.fix.message)}`] : []),
	])];
}

export function pullRequestBody(state: FlowState): string {
	const n = state.issue.number, summary = state.commit?.summary.trim();
	const indications = state.indications.filter((i) => i.step === "implementation");
	return [PR_MARKER, `Closes #${n}`, "", `_PR draft abierto por OMI Flow para el issue #${n} · ${text(state.issue.title)}._`, "",
		"## Qué cambia", summary ? prose(summary) : "_El Implementador no dejó un resumen._", "",
		"## Gates", "Lo que corrió OMI sobre el commit, antes del push.", "", ...gates(state),
		...(indications.length ? ["", "## Indicaciones de la persona", ...indications.map((i) => `- ${prose(i.text)}`)] : []),
		...rounds(state),
		"", `<sub>Base ${code(state.base.commit.slice(0, 12))} de origin/main · rama ${code(state.branch)}.</sub>`]
		.map((line, index) => index === 0 ? line : defang(line)).join("\n");
}
