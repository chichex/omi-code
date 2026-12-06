import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { GitSnapshot } from "./data.ts";
import { STAGE_STATUSES, OBSERVED_MODES, type StageProgress } from "../../harness/progress.ts";
import { PHASES, PHASES_V1 } from "../../harness/phases.ts";
import { CONTINUITY_PAUSE_TITLE } from "../../harness/continuity-pause-text.ts";
import { field, notice, section, type ModalEntry } from "./modals.ts";
import { fit, sidebarSection } from "./presentation.ts";
import { SEMANTICS, type Semantic } from "./semantics.ts";

/** Observed workflow metadata only. UI never runs steps or derives check results. */
export interface WorkflowProgress {
 id: string; issueNumber: number; worktree: string; branch: string;
 phaseLabel: string; routeLabel: string; activity: string;
 status: "active" | "waiting" | "paused" | "complete";
 completedSteps: number; totalSteps: number; passedChecks: number; totalChecks: number;
 blockedReason: string; details: string[];
 stages?: StageProgress[];
 /** Avisos de lentes: se muestran, no bloquean. */
 warnings?: string[];
 /** Una línea por PR del stack: número, base, pasos y estado. */
 stack?: string[];
 /** Review/Land/Ship observados: rondas, presupuesto, checks, hallazgos y bloqueos. Sin lifecycle, el aviso de que no los hubo. */
 lifecycle?: string[];
 /** Una línea para paneles bajos. */
 lifecycleSummary?: string;
 /** Motivo vigente de la pausa de continuidad, con su próximo paso. Se muestra como aviso. */
 lifecyclePause?: string;
 /** De quién se espera algo, sólo cuando el harness lo sabe: hoy, una espera de la persona. Ausente, la vista no atribuye la espera a nadie. */
 dependsOn?: "person";
}
const clean = (value: string): string => {
 const plain = stripTerminalSequences(value).replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
 const bounded = plain.slice(0, 1000);
 return /[\ud800-\udbff]$/.test(bounded) ? bounded.slice(0, -1) : bounded;
};
function checkoutPath(path: string): string { try { return realpathSync.native(path); } catch { return resolve(path); } }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const counter = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const identity = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && cleanIdentity(value) === value;
// Identity must not change when sanitized: never turn a different checkout into a match.
const cleanIdentity = (value: string): string => stripTerminalSequences(value).replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === "string" && values.some(v => v === value);
function parseStages(value: unknown): StageProgress[] | undefined {
 if (!Array.isArray(value)) return;
 const catalog = value.length === PHASES.length ? PHASES : value.length === PHASES_V1.length ? PHASES_V1 : undefined;
 if (!catalog) return;
 const stages: StageProgress[] = [];
 for (const [index, s] of value.entries()) {
  const phase = catalog[index];
  if (!phase || !record(s) || s.id !== phase.id || typeof s.label !== "string" || typeof s.current !== "boolean" || !oneOf(STAGE_STATUSES, s.status) || !oneOf(OBSERVED_MODES, s.observed) || !oneOf(["unknown", "inline", "subagents"] as const, s.planned)) return;
  stages.push({ id: phase.id, label: clean(s.label), current: s.current, status: s.status, planned: s.planned, observed: s.observed });
 }
 return stages.filter(s => s.current).length === 1 ? stages : undefined;
}
function parseProgress(value: unknown): WorkflowProgress | undefined {
 if (!record(value) || !identity(value.id) || !identity(value.worktree) || !isAbsolute(value.worktree) || !identity(value.branch)) return;
 if (!counter(value.issueNumber) || value.issueNumber === 0 || !counter(value.completedSteps) || !counter(value.totalSteps) || !counter(value.passedChecks) || !counter(value.totalChecks)) return;
 if (value.completedSteps > value.totalSteps || value.passedChecks > value.totalChecks) return;
 if (value.status !== "active" && value.status !== "waiting" && value.status !== "paused" && value.status !== "complete") return;
 if (typeof value.phaseLabel !== "string" || typeof value.routeLabel !== "string" || typeof value.activity !== "string" || typeof value.blockedReason !== "string") return;
 if (!Array.isArray(value.details) || !value.details.every((line: unknown) => typeof line === "string")) return;
 const stages = value.stages === undefined ? undefined : parseStages(value.stages);
 if (value.stages !== undefined && !stages) return;
 const lines = (field: unknown) => field === undefined || Array.isArray(field) && field.every((line: unknown) => typeof line === "string");
 if (!lines(value.warnings) || !lines(value.stack) || !lines(value.lifecycle) || value.lifecycleSummary !== undefined && typeof value.lifecycleSummary !== "string" || value.lifecyclePause !== undefined && typeof value.lifecyclePause !== "string") return;
 if (value.dependsOn !== undefined && value.dependsOn !== "person") return;
 // Extra fields are ignored; copies contain only the public presentation contract.
 return { id: value.id, issueNumber: value.issueNumber, worktree: value.worktree, branch: value.branch,
  phaseLabel: clean(value.phaseLabel), routeLabel: clean(value.routeLabel), activity: clean(value.activity), status: value.status,
  completedSteps: value.completedSteps, totalSteps: value.totalSteps, passedChecks: value.passedChecks, totalChecks: value.totalChecks,
  blockedReason: clean(value.blockedReason), details: value.details.slice(0, 100).map(clean), ...(stages ? { stages } : {}), ...(Array.isArray(value.warnings) ? { warnings: value.warnings.slice(0, 20).map(clean) } : {}), ...(Array.isArray(value.stack) ? { stack: value.stack.slice(0, 20).map(clean) } : {}),
  ...(Array.isArray(value.lifecycle) ? { lifecycle: value.lifecycle.slice(0, 40).map(clean) } : {}), ...(typeof value.lifecycleSummary === "string" ? { lifecycleSummary: clean(value.lifecycleSummary) } : {}),
  ...(typeof value.lifecyclePause === "string" ? { lifecyclePause: clean(value.lifecyclePause) } : {}), ...(value.dependsOn === "person" ? { dependsOn: "person" as const } : {}) };
}
export function matchingWorkflow(progress: WorkflowProgress | undefined, cwd: string, git: GitSnapshot | undefined): WorkflowProgress | undefined {
 if (!progress || !git || git.detached || git.branch !== progress.branch || checkoutPath(git.root) !== checkoutPath(progress.worktree)) return;
 const child = relative(checkoutPath(progress.worktree), checkoutPath(cwd));
 return child === "" || child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child) ? progress : undefined;
}
export class WorkflowProgressMonitor {
 private progress: WorkflowProgress | undefined;
 consume(event: unknown): boolean {
  if (!record(event) || !Object.hasOwn(event, "progress")) return false;
  if (event.progress === undefined) { this.clear(); return true; }
  const progress = parseProgress(event.progress); if (!progress) return false;
  this.progress = progress; return true;
 }
 current(cwd: string, git: GitSnapshot | undefined): WorkflowProgress | undefined {
  const current = matchingWorkflow(this.progress, cwd, git);
  return current ? { ...current, details: [...current.details], ...(current.stages ? { stages: current.stages.map(s => ({ ...s })) } : {}), ...(current.warnings ? { warnings: [...current.warnings] } : {}), ...(current.stack ? { stack: [...current.stack] } : {}), ...(current.lifecycle ? { lifecycle: [...current.lifecycle] } : {}) } : undefined;
 }
 clear(): void { this.progress = undefined; }
}
const stageLabels = { pending: "Pendiente", conditional: "Condicional", active: "En curso", done: "Cumplida", "not-applicable": "No aplica", waiting: "Esperando", paused: "Pausada", failed: "Falló un check/lente", interrupted: "Interrumpida", warning: "Con avisos" } satisfies Record<StageProgress["status"], string>;
const symbols = { pending: "○", conditional: "?", active: "▶", done: "✓", "not-applicable": "–", waiting: "!", paused: "Ⅱ", failed: "×", interrupted: "!", warning: "△" } satisfies Record<StageProgress["status"], string>;
const plannedLabels = { unknown: "sin definir", inline: "inline", subagents: "subagentes" };
const modeLabels = { unknown: "sin observar", inline: "inline", subagent: "subagente", mixed: "inline + subagente", "isolated-lens": "lente aislado", "inline+lens": "inline + lente aislado", "subagent+lens": "subagente + lente aislado", "mixed+lens": "inline + subagente + lente aislado" } satisfies Record<StageProgress["observed"], string>;
const shortModes = { ...modeLabels, unknown: "?", mixed: "inline+sub", "isolated-lens": "lente", "inline+lens": "inline+lente", "subagent+lens": "sub+lente", "mixed+lens": "mixto+lente" };
function stageColor(s: StageProgress): ThemeColor { return s.status === "failed" ? "error" : s.status === "waiting" || s.status === "paused" || s.status === "interrupted" || s.status === "warning" ? "warning" : s.current ? "accent" : s.status === "done" ? "success" : "muted"; }
function stageRow(t: Theme, s: StageProgress): string {
 return t.fg(stageColor(s), `${s.current ? ">" : " "} ${symbols[s.status]} ${clean(s.label)} · ${shortModes[s.observed]}${s.planned === "unknown" ? "" : ` (prev:${s.planned === "subagents" ? "sub" : "inline"})`}`);
}
/** El estado del trabajo como lo informa el harness, con el símbolo y el color del vocabulario común. */
const headStatus = { active: ["running", "En curso"], waiting: ["waiting", "En espera"], paused: ["waiting", "Pausado"], complete: ["ok", "Completo"] } as const satisfies Record<WorkflowProgress["status"], readonly [Semantic, string]>;
/** Lo que se destaca arriba cuando la etapa actual tiene evidencia observada de algo que mirar. No dice que alguien deba intervenir. */
const stageNotice: Partial<Record<StageProgress["status"], readonly [Semantic, string]>> = { failed: ["failed", "Falló un check o lente en la etapa actual"], interrupted: ["attention", "Etapa interrumpida"], warning: ["attention", "Con avisos de lentes · no bloquean, salvo un blocker de seguridad"] };
/** Una fila de estado de punta a punta: símbolo y texto con el color del estado. */
const stateRow = (t: Theme, kind: Semantic, label: string): string => t.fg(SEMANTICS[kind].color, ` ${SEMANTICS[kind].symbol} ${label}`);
/** Presenter compartido con el detalle; el scroll/foco pertenecen a ReadView, no al dominio.
 * De arriba abajo: la situación (estado, actividad, bloqueo, de quién depende), una fila por etapa y, en un segundo nivel, Previsto y Real. */
export function workflowProgressView(t: Theme, progress: WorkflowProgress | undefined, width: number): string[] {
 const lines = [t.bold(" Recorrido del harness"), t.fg("dim", " ↑↓ / PgUp PgDn desplazar · Esc chat · Sólo lectura"), ""];
 if (!progress) lines.push(" Sin progreso de desarrollo para el checkout y la rama actuales.");
 else {
  const p = progress, [kind, status] = headStatus[p.status], now = p.stages?.find(s => s.current), notice = now ? stageNotice[now.status] : undefined;
  lines.push(t.bold(` Issue #${p.issueNumber} · ${clean(p.routeLabel)}`), stateRow(t, kind, `${status} · ${clean(p.phaseLabel)}`), ` Actividad: ${clean(p.activity) || "sin actividad informada"}`,
   ...(p.blockedReason ? [stateRow(t, "blocked", `Bloqueo · ${clean(p.blockedReason)}`)] : []),
   ...(p.dependsOn === "person" ? [stateRow(t, "attention", "Requiere tu intervención · depende de la persona")] : []),
   ...(notice ? [stateRow(t, notice[0], notice[1])] : []), t.fg("muted", ` ${counts(p)}`), "", t.fg("accent", " ETAPAS"));
  if (!p.stages) lines.push(" Etapas no informadas por este harness.");
  for (const s of p.stages ?? []) lines.push(t.fg(stageColor(s), ` ${s.current ? ">" : " "} ${symbols[s.status]} ${clean(s.label)} · ${stageLabels[s.status]}`));
  if (p.stages) lines.push(t.fg("dim", " Símbolos: > etapa actual · ▶ en curso · ✓ cumplida · ○ pendiente · ? condicional · – no aplica · ! espera · Ⅱ pausa · × falló · △ avisos"));
  if (p.warnings?.length) lines.push("", t.fg("warning", t.bold(" Avisos de lentes · no bloquean, salvo un blocker de seguridad")), ...p.warnings.map(w => t.fg("warning", ` △ ${clean(w)}`)));
  if (p.stack?.length) lines.push("", t.bold(" Stack de PRs"), ...p.stack.map(line => ` ${clean(line)}`));
  if (p.lifecycle?.length || p.lifecyclePause) lines.push("", t.bold(" Review · Land · Ship"), ...(p.lifecyclePause ? [t.fg("warning", ` ${symbols.paused} ${CONTINUITY_PAUSE_TITLE} · ${clean(p.lifecyclePause)}`)] : []),
   ...(p.lifecycle ?? []).map(line => t.fg(/^(Bloqueo|Lifecycle no habilitado)/.test(line) ? "warning" : "text", ` ${clean(line)}`)));
  if (p.stages) {
   lines.push("", t.fg("accent", " PREVISTO Y REAL · segundo nivel"), t.fg("dim", " Previsto no confirma ejecución; Real es lo observado. Los lentes son llamadas aisladas."));
   for (const s of p.stages) {
    const planned = `Previsto: ${plannedLabels[s.planned]}`, real = `Real: ${modeLabels[s.observed]}`;
    // Ancho de sobra: una línea por etapa. Si no, la etapa y debajo cada valor, para que ninguno se corte.
    if (width >= 100) lines.push(` ${clean(s.label).padEnd(22)} ${t.fg("muted", `${planned} · ${real}`)}`);
    else lines.push(` ${clean(s.label)}`, t.fg("muted", `     ${planned}`), t.fg("muted", `     ${real}`));
   }
  }
  lines.push("", " Esta vista no ejecuta ni aprueba pasos, checks o publicaciones.");
 }
 return lines.flatMap(line => wrapTextWithAnsi(line, Math.max(1, width))).map(line => fit(line, width));
}
const statuses = { active: "En curso", waiting: "Esperando", paused: "Pausado", complete: "Completo" } satisfies Record<WorkflowProgress["status"], string>;
function tone(progress: WorkflowProgress): ThemeColor { return progress.blockedReason || progress.status === "waiting" || progress.status === "paused" ? "warning" : "accent"; }
const counts = (p: WorkflowProgress): string => `Pasos ${p.completedSteps}/${p.totalSteps} · ${p.totalChecks ? `Checks ${p.passedChecks}/${p.totalChecks}` : "sin checks informados"}`;
const shortcut = (value: string, width: number): string => `${fit(value, Math.max(0, width - 8)).trimEnd()} · Ctrl6`;
export function workflowProgressPanel(theme: Theme, progress: WorkflowProgress, width: number, maxRows: number): string[] {
 const p = progress; const color = tone(p);
 const rows = [sidebarSection(theme, `PROGRESO · #${p.issueNumber}`, width, color),
  theme.fg(color, `${statuses[p.status]} · ${clean(p.phaseLabel)}`),
  theme.fg("muted", `Ruta: ${clean(p.routeLabel)}`),
  p.blockedReason ? clean(p.activity) || "Sin actividad informada" : shortcut(clean(p.activity) || "Sin actividad informada", width), theme.fg("muted", counts(p)),
  ...(p.blockedReason ? [theme.fg("warning", shortcut(`! ${clean(p.blockedReason)}`, width))] : []),
  ...(p.warnings?.length ? [theme.fg("warning", shortcut(`△ Avisos de lentes: ${p.warnings.length}`, width))] : []),
  ...(p.lifecyclePause ? [theme.fg("warning", `${symbols.paused} ${clean(p.lifecyclePause)}`)] : []),
  ...(p.lifecycleSummary ? [theme.fg("muted", clean(p.lifecycleSummary))] : []),
  ...(p.stages ?? []).map(s => stageRow(theme, s)),
  theme.fg("dim", "Ctrl6 · /omi-progress · detalle >")];
 // Blocking reason takes precedence over activity in extremely short panels.
 if (maxRows < rows.length && p.blockedReason && maxRows >= 2) rows.splice(Math.max(1, maxRows - 1), rows.length, theme.fg("warning", `! ${clean(p.blockedReason)}`));
 return rows.slice(0, Math.max(0, maxRows)).map((row) => fit(row, width));
}
export function workflowProgressDetail(progress: WorkflowProgress | undefined): ModalEntry[] {
 if (!progress) return [notice("Sin progreso de desarrollo para el checkout y la rama actuales.")];
 const p = progress;
 return [field("Issue", `#${p.issueNumber}`, "accent"), field("Etapa", clean(p.phaseLabel)), field("Ruta", clean(p.routeLabel)),
  field("Estado", statuses[p.status], tone(p)), ...(p.dependsOn === "person" ? [field("Depende de", "la persona · requiere tu intervención", "warning")] : []), field("Actividad", clean(p.activity) || "sin actividad informada"),
  field("Pasos", `${p.completedSteps}/${p.totalSteps}`), field("Checks", p.totalChecks ? `${p.passedChecks}/${p.totalChecks} pasaron` : "sin checks informados"),
  field("Bloqueo", clean(p.blockedReason) || "sin bloqueo informado", tone(p)), "", section("Checkout"), field("Worktree", cleanIdentity(p.worktree)), field("Rama", cleanIdentity(p.branch)),
  "", notice("Sólo datos informados por el harness; este panel no ejecuta pasos ni checks."), section("Recorrido"),
  ...(p.stages ?? []).flatMap(s => [notice(`${s.current ? "> " : ""}${clean(s.label)} · ${stageLabels[s.status]}`, "text"), notice(`Previsto: ${plannedLabels[s.planned]} · Real: ${modeLabels[s.observed]}`)]),
  ...(p.warnings?.length ? [section("Avisos de lentes (no bloquean, salvo un blocker de seguridad)"), ...p.warnings.map((line) => notice(clean(line), "warning"))] : []),
  ...(p.stack?.length ? [section("Stack de PRs"), ...p.stack.map((line) => notice(clean(line), "text"))] : []),
  ...(p.lifecycle?.length || p.lifecyclePause ? [section("Review · Land · Ship"), ...(p.lifecyclePause ? [notice(`${CONTINUITY_PAUSE_TITLE} · ${clean(p.lifecyclePause)}`, "warning")] : []),
   ...(p.lifecycle ?? []).map((line) => notice(clean(line), /^(Bloqueo|Lifecycle no habilitado)/.test(line) ? "warning" : "text"))] : []),
  section("Detalle observado"), ...p.details.map((line) => notice(clean(line), "text"))];
}
