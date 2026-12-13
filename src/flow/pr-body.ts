// Cuerpo del PR draft que abre OMI Flow: presentación pura del estado, sin Git ni GitHub. Todo dato del modelo, de un
// comando o de la persona pasa por flow/markdown.ts: en GitHub nada queda activo. La salida de los gates no entra: nadie
// la revisa antes de publicar y puede traer credenciales. Con las rondas de revisión de `pr` (#143), el cuerpo las suma.
import { opensRound, redact } from "./findings.ts";
import { cell, code, prose, text } from "./markdown.ts";
import { discardedList, findingLine, fit, GITHUB_TEXT_LIMIT, publishable, unaskedLine, unaskedList, unverifiedTail } from "./review-comment.ts";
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
/** Las rondas en `budget` caracteres: cada una tiene su parte, y lo que no entra queda en el comentario de esa ronda en el PR. */
function rounds(state: FlowState, budget: number): string[] {
	const all = state.rounds ?? [];
	if (!all.length) return [];
	// 1 000 de reserva por ronda para lo que no se recorta con el reparto: el título, el motivo de «sin verificar» (hasta 300), los lentes sin resultado y la corrección.
	const share = Math.max(1000, Math.floor(budget / all.length) - 1000);
	return ["", "## Revisión", "Las rondas de los lentes de `pr` y lo que se hizo con cada hallazgo.", ...all.flatMap((round) => {
		// Con descartados, la ronda reparte su parte: lo descartado ocupa un tercio, y con el mismo tope que en el comentario de la ronda. Los
		// comentarios que no piden nada, un cuarto.
		const dropped = round.discarded ?? [], side = dropped.length ? Math.floor(share / 3) : 0, unasked = round.unasked ?? [], quietSide = unasked.length ? Math.floor(share / 4) : 0, more = (left: number) => `- … y ${left} más en el comentario de la ronda ${round.number}`;
		return [
			"", `### Ronda ${round.number} · ${code(round.commit.slice(0, 7))}${round.skipped ? " · la persona la salteó" : ""}`,
			...(round.unverified ? [`Sin verificar: el verificador no dio resultado (${publishable(round.unverified, 300)}), ${unverifiedTail(round, true)}`] : []),
			...(round.findings.length
				? fit(round.findings.map((finding) => `${findingLine(finding)}${result(finding, round.fix)}`), share - side - quietSide, more)
				: [round.skipped ? "Sin revisar." : "Sin hallazgos."]),
			...(dropped.length ? ["Descartados por el verificador (no abren ronda):", ...discardedList(dropped, side)] : []),
			...(unasked.length ? [unaskedLine(unasked.length), ...unaskedList(unasked, quietSide)] : []),
			...(round.missing.length ? [`Lentes sin resultado: ${[...new Set(round.missing.map((miss) => miss.lens))].map(code).join(", ")}.`] : []),
			...(round.fix ? [`Corrección: ${code(round.fix.sha.slice(0, 7))} ${text(redact(round.fix.message))}`] : []),
		];
	})];
}

export function pullRequestBody(state: FlowState): string {
	const n = state.issue.number, summary = state.commit?.summary.trim();
	// Las que recibió el Implementador antes del PR: las de `implementation` y las de `plan`, que también le llegan.
	const indications = state.indications.filter((i) => i.step === "implementation" || i.step === "plan");
	const head = [PR_MARKER, `Closes #${n}`, "", `_PR draft abierto por OMI Flow para el issue #${n} · ${text(state.issue.title)}._`, "",
		"## Qué cambia", summary ? prose(summary) : "_El Implementador no dejó un resumen._", "",
		"## Gates", "Lo que corrió OMI sobre el commit, antes del push.", "", ...gates(state),
		...(indications.length ? ["", "## Indicaciones de la persona", ...indications.map((i) => `- ${prose(i.text)}`)] : [])];
	const tail = ["", `<sub>Base ${code(state.base.commit.slice(0, 12))} de origin/main · rama ${code(state.branch)}.</sub>`];
	// El presupuesto de OMI para el cuerpo (`GITHUB_TEXT_LIMIT`, un límite propio bajo los 65 536 que documenta GitHub): las rondas usan lo que queda, así sumarlas no lo pasa.
	const room = GITHUB_TEXT_LIMIT - [...head, ...tail].join("\n").length;
	return [...head, ...rounds(state, room), ...tail].map((line, index) => index === 0 ? line : defang(line)).join("\n");
}
