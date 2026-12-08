// Cuerpo del PR draft que abre OMI Flow: presentación pura del estado, sin Git ni GitHub. Todo dato del modelo, de un
// comando o de la persona pasa por flow/markdown.ts: en GitHub nada queda activo. La salida de los gates no entra: nadie
// la revisa antes de publicar y puede traer credenciales.
import { cell, code, prose, text } from "./markdown.ts";
import type { FlowState, GateRun } from "./state.ts";

export const PR_MARKER = "<!-- omi-flow:pr -->";
const RESULT: Record<GateRun["outcome"], string> = { passed: "✅ pasa", failed: "❌ falla", interrupted: "⚠️ cortado" };
const defang = (body: string) => body.replace(/<!--(\s*omi-flow:)/g, "&lt;!--$1");

function gates(state: FlowState): string[] {
	if (!state.gates.length) return ["Sin gates en `.omi/flow.json`: OMI no corrió nada antes de abrir el PR."];
	const red = new Set(state.baseline.filter((run) => run.outcome !== "passed").map((run) => run.command));
	return ["| Comando | Resultado |", "|---|---|", ...state.gates.map((run) => `| ${cell(code(run.command))} | ${RESULT[run.outcome]}${red.has(run.command) ? " · estaba en rojo en origin/main" : ""} |`)];
}

export function pullRequestBody(state: FlowState): string {
	const n = state.issue.number, summary = state.commit?.summary.trim();
	const indications = state.indications.filter((i) => i.step === "implementation");
	return [PR_MARKER, `Closes #${n}`, "", `_PR draft abierto por OMI Flow para el issue #${n} · ${text(state.issue.title)}._`, "",
		"## Qué cambia", summary ? prose(summary) : "_El Implementador no dejó un resumen._", "",
		"## Gates", "Lo que corrió OMI sobre el commit, antes del push.", "", ...gates(state),
		...(indications.length ? ["", "## Indicaciones de la persona", ...indications.map((i) => `- ${prose(i.text)}`)] : []),
		"", `<sub>Base ${code(state.base.commit.slice(0, 12))} de origin/main · rama ${code(state.branch)}.</sub>`]
		.map((line, index) => index === 0 ? line : defang(line)).join("\n");
}
