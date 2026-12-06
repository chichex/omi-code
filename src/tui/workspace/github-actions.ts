import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { readCommand, type GitSnapshot, type ReadCommand } from "./data.ts";
import { align, fit, sidebarSection, text } from "./presentation.ts";
import { SEMANTICS, type Semantic } from "./semantics.ts";

export const ACTION_GROUPS = [
	{ id: "reviews", label: "Claude reviews", workflow: "claude-review.yml" },
	{ id: "releases", label: "Releases", workflow: "release.yml" },
] as const;
export type ActionGroup = typeof ACTION_GROUPS[number]["id"];
/** `branch`: la rama que pidió el workflow (headBranch); sin ella una corrida nunca se agrupa con otra. */
export interface ActionRun { id: number; name: string; status: string; conclusion: string; createdAt: string; url: string; branch?: string }
export interface ActionState { runs?: ActionRun[]; error?: string }
export async function readActionRuns(git: GitSnapshot, group: ActionGroup, signal?: AbortSignal, run: ReadCommand = readCommand): Promise<ActionRun[]> {
	const workflow = ACTION_GROUPS.find((item) => item.id === group)!.workflow;
	const result = await run("gh", ["run", "list", "--workflow", workflow, "--limit", "3", "--json", "databaseId,displayTitle,headBranch,status,conclusion,createdAt,url"], git.root, signal);
	if (result.code !== 0 || result.truncated) throw new Error("Actions no disponible");
	const raw: unknown = JSON.parse(result.stdout);
	if (!Array.isArray(raw)) throw new Error("Respuesta de Actions no válida");
	return raw.slice(0, 3).map((value: unknown) => {
		if (!value || typeof value !== "object") throw new Error("Run no válido");
		const item = value as Record<string, unknown>;
		if (!Number.isSafeInteger(item.databaseId) || Number(item.databaseId) <= 0 || typeof item.status !== "string") throw new Error("Run no válido");
		return { id: Number(item.databaseId), name: typeof item.displayTitle === "string" && item.displayTitle ? item.displayTitle : typeof item.headBranch === "string" ? item.headBranch : `#${item.databaseId}`,
			status: item.status, conclusion: typeof item.conclusion === "string" ? item.conclusion : "", createdAt: typeof item.createdAt === "string" ? item.createdAt : "", url: typeof item.url === "string" ? item.url : "",
			...(typeof item.headBranch === "string" && item.headBranch ? { branch: item.headBranch } : {}) };
	});
}
export function runAge(date: string, now = Date.now()): string {
	const at = Date.parse(date); if (!Number.isFinite(at)) return "—";
	const minutes = Math.max(0, Math.floor((now - at) / 60000));
	return minutes < 1 ? "ahora" : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
const FAILED = ["failure", "timed_out", "startup_failure", "action_required"];
// Símbolo y color salen del vocabulario común: ◷ en espera va con el color de advertencia, como en Progreso e Issues.
// Lo terminado sin éxito ni fallo (cancelado, omitido, neutral) sigue como − tenue: no es un estado del vocabulario.
const look = (semantic: Semantic): readonly [string, ThemeColor] => [SEMANTICS[semantic].symbol, SEMANTICS[semantic].color] as const;
function runLook(run: ActionRun): readonly [string, ThemeColor] {
	return run.status !== "completed" ? look(run.status === "in_progress" ? "running" : "waiting")
		: run.conclusion === "success" ? look("ok")
		: FAILED.includes(run.conclusion) ? look("failed") : ["−", "dim"] as const;
}
function actionRunStatus(theme: Theme, run: ActionRun): string {
	const [icon, color] = runLook(run);
	return theme.fg(color, icon);
}
/** Agrupa sólo lo comprobado: misma rama y mismo título (el workflow ya es el mismo por grupo de la lista). Sin rama, cada corrida va sola. Orden: primera aparición. */
export function groupRuns(runs: readonly ActionRun[]): ActionRun[][] {
	const groups: ActionRun[][] = []; const byKey = new Map<string, ActionRun[]>();
	for (const run of runs) {
		const key = run.branch ? JSON.stringify([run.branch, run.name]) : undefined;
		const group = key ? byKey.get(key) : undefined;
		if (group) { group.push(run); continue; }
		const created = [run]; groups.push(created);
		if (key) byKey.set(key, created);
	}
	return groups;
}
const ORDER = ["✓", "✗", "●", "◷", "−"];
/** `×3`, y el desglose por estado sólo si no son todas iguales: un fallo anterior nunca queda escondido bajo el último ✓. */
function groupCounts(group: readonly ActionRun[]): string {
	const counts = new Map<string, number>();
	for (const run of group) { const [icon] = runLook(run); counts.set(icon, (counts.get(icon) ?? 0) + 1); }
	const breakdown = counts.size > 1 ? ORDER.filter((icon) => counts.has(icon)).map((icon) => `${icon}${counts.get(icon)}`) : [];
	return [`×${group.length}`, ...breakdown].join(" ");
}
export function actionRunLine(theme: Theme, run: ActionRun, width: number, now = Date.now()): string {
	const icon = actionRunStatus(theme, run);
	const age = theme.fg("dim", runAge(run.createdAt, now)); const ageWidth = visibleWidth(age);
	if (width < ageWidth + 6) return fit(icon, width);
	return `${icon} ${fit(text(run.name), width - ageWidth - 4)}  ${age}`;
}
/** Una corrida sola se ve como siempre; varias del mismo PR, en una fila con su conteo. La más reciente da el ícono. */
export function actionGroupLine(theme: Theme, group: readonly ActionRun[], width: number, now = Date.now()): string {
	const latest = group[0]!;
	if (group.length < 2) return actionRunLine(theme, latest, width, now);
	const icon = actionRunStatus(theme, latest);
	const age = theme.fg("dim", runAge(latest.createdAt, now)); const suffix = theme.fg("dim", groupCounts(group));
	const room = width - visibleWidth(age) - visibleWidth(suffix) - 5;
	if (room < 4) return fit(`${icon} ${suffix}`, width);
	return `${icon} ${fit(text(latest.name), room)} ${suffix}  ${age}`;
}
// count = 0 conserva ambos workflows en tres filas cuando no caben las ejecuciones.
export function actionsPanel(theme: Theme, states: Record<ActionGroup, ActionState>, width: number, count = 3, now = Date.now()): string[] {
	const lines = [sidebarSection(theme, "GITHUB ACTIONS", width, "mdLink")];
	for (const [index, group] of ACTION_GROUPS.entries()) {
		const state = states[group.id];
		const groups = state.runs ? groupRuns(state.runs) : [];
		if (count < 1) {
			const latest = state.runs?.[0]; const first = groups[0] ?? [];
			// Varias corridas del mismo PR: el resumen conserva cuántas son y si alguna falló.
			const failed = first.filter((item) => runLook(item)[0] === "✗").length;
			const many = first.length > 1 ? ` ${theme.fg("dim", `×${first.length}${failed ? ` ✗${failed}` : ""}`)}` : "";
			const error = state.error === "Proyecto sin confianza" ? "Sin confianza" : state.error === "Sin repositorio Git" ? "Sin repo Git" : state.error;
			const summary = error ? theme.fg("warning", state.runs ? "Desactualizado" : error)
				: latest ? `${actionRunStatus(theme, latest)}${many} ${theme.fg("dim", runAge(latest.createdAt, now))}`
				: theme.fg("dim", state.runs ? "Sin runs" : "Consultando…");
			lines.push(align(theme.bold(group.label), summary, width));
			continue;
		}
		if (index) lines.push("");
		lines.push(theme.bold(group.label));
		if (state.error) lines.push(theme.fg("warning", state.runs ? "Datos desactualizados" : state.error));
		if (state.runs?.length) lines.push(...groups.slice(0, count).map((runs) => actionGroupLine(theme, runs, width, now)));
		else if (!state.error) lines.push(theme.fg("dim", state.runs ? "Sin ejecuciones" : "Consultando…"));
	}
	return lines.map((line) => fit(line, width));
}
