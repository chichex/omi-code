import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { createWorkflow } from "../src/harness/state.ts";
import { developmentProgress } from "../src/tui/development-view.ts";
import * as ui from "../src/tui/workspace/workflow-progress.ts";
import { workspaceSidebar } from "../src/tui/workspace/sidebar.ts";
import { SubagentMonitor } from "../src/tui/workspace/subagents.ts";
import type { GitSnapshot } from "../src/tui/workspace/data.ts";

const progress = () => developmentProgress(createWorkflow({ number: 42, title: "Feature", body: "Details", url: "https://example.test/42", hash: "old" }, { root: "/repo", commonDir: "/repo/.git", branch: "work", baseCommit: "base" }, "workflow", "now"));
const git: GitSnapshot = { root: "/repo", gitDir: "/repo/.git", commonDir: "/repo/.git", mainRoot: "/repo", linked: false, branch: "work", detached: false, changes: [], changeCount: 0, tracking: false, ahead: undefined, behind: undefined };
const plain = (lines: string[]) => lines.map(stripTerminalSequences).join("\n");

test("stage bus validates full ordered journey and copies nested metadata defensively", () => {
 const monitor = new ui.WorkflowProgressMonitor(); const p = progress();
 assert.equal(monitor.consume({ progress: p }), true);
 assert.equal(monitor.current("/repo", git)?.stages?.length, 11);
 p.stages![0]!.label = "changed";
 const current = monitor.current("/repo", git)!; assert.equal(current.stages?.[0]?.label, "Explorar");
 current.stages![0]!.label = "changed again"; assert.equal(monitor.current("/repo", git)?.stages?.[0]?.label, "Explorar");
 for (const stages of [[{ ...progress().stages![0], observed: "imagined" }], Array(12).fill(progress().stages![0]), progress().stages!.toReversed(), [{ ...progress().stages![0], status: "invented" }]]) assert.equal(monitor.consume({ progress: { ...progress(), stages } }), false);
 const hostile = progress(); hostile.stages![0]!.label = "漢字🙂\x1b]0;BAD\x07\n\u202e";
 assert.equal(monitor.consume({ progress: hostile }), true);
 assert.doesNotMatch(JSON.stringify(monitor.current("/repo", git)), /BAD|\\u001b|\\n|\u202e/);
});

test("tall sidebar shows complete states and modes; compact preserves panels and advertises screen 6", () => {
 for (const name of ["dark", "light"]) for (const height of [20, 26, 64]) {
  const p = progress(); p.stages![0]!.observed = "mixed";
  const frame = workspaceSidebar({ theme: getThemeByName(name)!, cwd: "/repo", height, git, gitError: false, actions: { reviews: {}, releases: {} }, context: { label: "—", percent: undefined, limit: undefined }, subagents: new SubagentMonitor(), workflowProgress: p }, 41);
  assert.equal(frame.lines.length, height); assert.ok(frame.lines.every(line => visibleWidth(line) === 41));
  for (const title of ["PROYECTO", "SESIÓN", "GITHUB ACTIONS", "OMI", "SUBAGENTES", "RECURSOS", "PROGRESO"]) assert.match(plain(frame.lines), new RegExp(title));
  assert.match(plain(frame.lines), /Ctrl.?6|6 · Progreso/);
  if (height === 64) for (const s of p.stages!) assert.ok(plain(frame.lines).includes(s.label), s.label);
  if (height === 64) assert.match(plain(frame.lines), /inline\+sub|mixto/);
 }
});

test("compact sidebar shows the whole journey or none of it, never a prefix that hides the current stage", () => {
 for (const blocked of [false, true]) for (let height = 20; height <= 64; height++) {
  const p = progress(); if (blocked) p.blockedReason = "Falta aprobación humana vigente";
  p.stages = p.stages!.map(s => ({ ...s, current: s.id === "implement", status: s.id === "implement" ? "active" : s.status }));
  const frame = workspaceSidebar({ theme: getThemeByName("dark")!, cwd: "/repo", height, git, gitError: false, actions: { reviews: {}, releases: {} }, context: { label: "—", percent: undefined, limit: undefined }, subagents: new SubagentMonitor(), workflowProgress: p }, 41);
  const lines = frame.lines.map(stripTerminalSequences);
  const shown = p.stages.filter(s => lines.some(line => /^│ [ >] \S /.test(line) && line.includes(` ${s.label} · `)));
  assert.ok(shown.length === 0 || shown.length === p.stages.length, `${height}${blocked ? " blocked" : ""}: ${shown.map(s => s.id).join(",")}`);
  assert.match(plain(frame.lines), blocked ? /Falta aprobación/ : /Ctrl.?6/);
 }
});

test("full screen presenter wraps stage status, planned and real modes in both themes and narrow widths", () => {
 assert.ok("workflowProgressView" in ui && typeof ui.workflowProgressView === "function", "full progress screen must exist");
 const render = ui.workflowProgressView as (theme: ReturnType<typeof getThemeByName>, p: ui.WorkflowProgress | undefined, width: number) => string[];
 for (const name of ["dark", "light"]) for (const width of [1, 28, 41, 80, 132]) {
  const p = progress(); const impl = p.stages!.find(s => s.id === "implement")!; impl.planned = "subagents";
  const lines = render(getThemeByName(name), p, width); assert.ok(lines.every(line => visibleWidth(line) === width));
  if (width >= 41) { assert.match(plain(lines), /Implementar/); assert.match(plain(lines), /Previsto: subagentes/); assert.match(plain(lines), /Real: sin observar/); assert.match(plain(lines), /Pendiente/); }
 }
 assert.match(plain(render(getThemeByName("dark"), undefined, 80)), /Sin progreso/);
});

// #122: la pantalla 6 se lee de arriba abajo: situación, una fila por etapa y, aparte, Previsto y Real.
const screen = (name: string, p: ui.WorkflowProgress | undefined, width: number) => ui.workflowProgressView(getThemeByName(name)!, p, width);
const flat = (lines: string[]) => lines.map(stripTerminalSequences).join(" ").replace(/\s+/g, " ");
const waitingOnPerson = () => ({ ...progress(), status: "waiting" as const, activity: "Esperando revisión de receta", dependsOn: "person" as const });

test("screen 6: la situación va arriba, cada etapa ocupa una fila y Previsto/Real quedan en un segundo nivel", () => {
 for (const name of ["dark", "light"]) for (const width of [41, 80, 132]) {
  const p = progress(); p.stages!.find(s => s.id === "implement")!.planned = "subagents"; p.stages!.find(s => s.id === "explore")!.observed = "inline";
  const shown = screen(name, p, width); assert.ok(shown.every(line => visibleWidth(line) === width), `${name} ${width}`);
  const lines = shown.map(stripTerminalSequences).map(line => line.trimEnd());
  const at = (needle: string) => lines.findIndex(line => line.includes(needle));
  const order = ["Issue #42", "En curso", "Actividad:", "Pasos 0/0", "ETAPAS", "PREVISTO Y REAL"].map(at);
  assert.ok(order.every(index => index >= 0), `${width}: ${order}`); assert.deepEqual(order, [...order].sort((a, b) => a - b), "estado, actividad y avance antes que las etapas, y éstas antes del segundo nivel");
  const second = at("PREVISTO Y REAL");
  for (const s of p.stages!) {
   const main = lines.slice(0, second).filter(line => new RegExp(`^ [> ] \\S ${s.label} · `).test(line));
   assert.equal(main.length, 1, `${width}: una sola fila para ${s.label}`); assert.doesNotMatch(main[0]!, /Previsto|Real/, "la fila principal no carga el segundo nivel");
  }
  assert.equal(lines.filter(line => /^ >/.test(line)).length, 1, "una sola etapa actual");
  const detail = lines.slice(second).join("\n");
  assert.equal(detail.match(/Previsto:/g)?.length, p.stages!.length); assert.equal(detail.match(/Real:/g)?.length, p.stages!.length);
  assert.match(detail, /Previsto: subagentes/); assert.match(detail, /Previsto: sin definir/); assert.match(detail, /Real: inline$/m); assert.match(detail, /Real: sin observar/);
  assert.match(flat(shown), /Sólo lectura/); assert.match(flat(shown), /no ejecuta ni aprueba pasos, checks o publicaciones/, "sigue siendo una vista de sólo lectura");
  assert.doesNotMatch(lines.join("\n"), /%/, "no inventa un porcentaje");
 }
});

test("screen 6: sólo dice que depende de la persona cuando el estado lo indica; un bloqueo o una espera sin dueño no inventan uno", () => {
 for (const name of ["dark", "light"]) for (const width of [28, 41, 80, 132]) {
  const person = screen(name, waitingOnPerson(), width); assert.ok(person.every(line => visibleWidth(line) === width), `${name} ${width}`);
  assert.match(flat(person), /◷ En espera ·/); assert.match(flat(person), /△ Requiere tu intervención · depende de la persona/); assert.match(flat(person), /Actividad: Esperando revisión de receta/);
  const turn = flat(screen(name, { ...progress(), status: "waiting", activity: "Esperando turno de checks · npm test en issue-98" }, width));
  assert.match(turn, /◷ En espera ·/); assert.match(turn, /Esperando turno de checks/); assert.doesNotMatch(turn, /persona|intervención|tu respuesta/, "una espera sin dueño informado no se atribuye a nadie");
  const active = flat(screen(name, progress(), width)); assert.match(active, /● En curso ·/); assert.doesNotMatch(active, /◷|persona|intervención/, "trabajando: no pide nada");
  const blocked = flat(screen(name, { ...progress(), blockedReason: "Falta aprobación humana vigente" }, width));
  assert.match(blocked, /■ Bloqueo · Falta aprobación humana vigente/); assert.doesNotMatch(blocked, /depende de la persona|Requiere tu intervención/, "el bloqueo dice qué pasa, no de quién depende");
  const paused = flat(screen(name, { ...progress(), status: "paused" }, width)); assert.match(paused, /◷ Pausado ·/);
  const done = flat(screen(name, { ...progress(), status: "complete" }, width)); assert.match(done, /✓ Completo ·/);
 }
 for (const name of ["dark", "light"]) {
  const theme = getThemeByName(name)!; const warn = theme.fg("warning", "x").split("x")[0]!, error = theme.fg("error", "x").split("x")[0]!;
  const row = (p: ui.WorkflowProgress, text: string) => screen(name, p, 132).find(line => stripTerminalSequences(line).includes(text))!;
  assert.ok(row(waitingOnPerson(), "Requiere tu intervención").startsWith(warn), "la intervención se destaca como aviso");
  assert.ok(row({ ...progress(), blockedReason: "Falta aprobación" }, "Bloqueo ·").startsWith(error), "el bloqueo tiene su propio color");
 }
});

test("screen 6: una etapa fallida, interrumpida o con avisos se nombra arriba, sin decir que alguien deba intervenir", () => {
 for (const [status, pattern] of [["failed", /✗ Falló un check o lente/], ["interrupted", /△ Etapa interrumpida/], ["warning", /△ Con avisos de lentes/]] as const) {
  const p = progress(); p.stages = p.stages!.map(s => s.current ? { ...s, status } : s);
  const lines = screen("dark", p, 80).map(stripTerminalSequences);
  const head = lines.findIndex(line => pattern.test(line)); assert.ok(head >= 0, status); assert.ok(head < lines.findIndex(line => line.includes("ETAPAS")), "antes de la lista de etapas");
  assert.doesNotMatch(flat(screen("dark", p, 80)), /Requiere tu intervención|depende de la persona/);
 }
});

test("progress bus: dependsOn sólo admite person, se copia defensivamente y cualquier otro valor se rechaza", () => {
 const monitor = new ui.WorkflowProgressMonitor();
 assert.equal(monitor.consume({ progress: waitingOnPerson() }), true); assert.equal(monitor.current("/repo", git)?.dependsOn, "person");
 for (const bad of ["agent", "service", "", "Person", 1, null, {}, ["person"]]) assert.equal(monitor.consume({ progress: { ...progress(), dependsOn: bad } }), false, JSON.stringify(bad));
 assert.equal(monitor.current("/repo", git)?.dependsOn, "person", "un valor inválido no pisa lo último válido");
 assert.equal(monitor.consume({ progress: { ...progress(), dependsOn: undefined } }), true); assert.equal(monitor.current("/repo", git)?.dependsOn, undefined);
 assert.equal(monitor.consume({ progress: { ...progress(), extra: "person" } }), true); assert.equal("extra" in (monitor.current("/repo", git) ?? {}), false);
});

test("progress detail: el detalle dice de quién depende sólo si consta y la lateral conserva sus filas", () => {
 const person = JSON.stringify(ui.workflowProgressDetail(waitingOnPerson())), none = JSON.stringify(ui.workflowProgressDetail(progress()));
 assert.match(person, /Depende de/); assert.match(person, /la persona/); assert.doesNotMatch(none, /Depende de/);
 for (const name of ["dark", "light"]) {
  const theme = getThemeByName(name)!;
  assert.equal(ui.workflowProgressPanel(theme, waitingOnPerson(), 41, 40).length, ui.workflowProgressPanel(theme, progress(), 41, 40).length, "la lateral no cambia de alto");
 }
});
