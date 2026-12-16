// Un lente de workflow de `pr` (#174, Fase 4b de OMI Flow): un workflow de GitHub Actions que revisa el PR y deja un artefacto `omi-review-v1`
// (Claude Review, .github/workflows/claude-review.yml). En cada ronda OMI lo dispara en la rama default con el PR, el HEAD revisado y una correlación
// única, encuentra su run por el `run-name` («omi-review-v1 PR #N <correlación>»), lo espera hasta su plazo, baja el artefacto, lo valida y pasa
// sus hallazgos al formato de OMI. Cualquier cosa que falle deja el lente «sin resultado», con el motivo: nunca frena la ronda. Un corte del flujo tira.
// El workflow no publica nada en el PR: lo publica OMI en el comentario de la ronda. Todo lo que trae el artefacto es dato: se valida antes de usarlo.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { Runner } from "../core/exec.ts";
import { CI_POLICY, minutes, type CiPolicy } from "./ci-wait.ts";
import type { FlowStep } from "./config.ts";
import { redact, safePath, type RawFinding } from "./findings.ts";
import { downloadArtifact, dispatchWorkflow, GitHubError, listWorkflowRuns, readWorkflowRun, type GitHub, type WorkflowRun } from "./github.ts";
import { terminalSafe } from "./terminal.ts";
import { shorten } from "./words.ts";

/** Un lente de workflow de un step: su id (el que sale en los hallazgos) y el `.yml` de .github/workflows/. */
export interface WorkflowLens { id: string; path: string }
/** Los lentes de workflow de un step, en el orden del `flow.json`. */
export const workflowLenses = (step: FlowStep): WorkflowLens[] => step.lenses.flatMap((lens) => lens.kind === "workflow" && lens.path ? [{ id: lens.id, path: lens.path }] : []);

/** El contrato del artefacto: lo que escribe scripts/review/contract.ts. */
export const REVIEW_CONTRACT = "omi-review-v1";
/** `workflow_dispatch` pide una rama, no un SHA: el workflow se dispara en la default, de la que OMI Flow sale (repoOf exige que sea main). */
export const DISPATCH_REF = "main";
/** Hasta cuándo se espera cada run, desde el disparo (el job tiene `timeout-minutes: 20`) y cuánto de eso se le da a GitHub para mostrarlo en la lista. Son los de `CI_POLICY`:
 * los tests de la sesión los reemplazan junto con el reloj. */
export const WORKFLOW_LIMIT_MS = CI_POLICY.workflowMs;
export const WORKFLOW_FIND_MS = CI_POLICY.workflowFindMs;
/** Cada cuánto se mira la lista mientras el run no aparece: un run nuevo se ve en unos segundos. */
const FIND_POLL_MS = 5_000;
/** El reloj de GitHub y el de esta máquina pueden diferir unos segundos: un run creado hasta este margen antes del disparo todavía cuenta como posterior. */
const SKEW_MS = 60_000;
/** Fallos de lectura seguidos que se toleran, sin contar errores definitivos de `gh`. */
const READ_FAILURES = 3;
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;

/** La correlación del run: única por flujo, ronda y lente. Ej.: «omi-flow-174-r1-claude_review-3fa9c01b». Cumple la forma que exige el contrato. */
export const correlationOf = (flow: number, round: number, lens: string): string => `omi-flow-${flow}-r${round}-${lens}-${randomBytes(4).toString("hex")}`;
/** El `run-name` del workflow con esa correlación. Ej.: «omi-review-v1 PR #7 omi-flow-174-r1-claude_review-3fa9c01b». */
export const runTitle = (pr: number, correlation: string): string => `${REVIEW_CONTRACT} PR #${pr} ${correlation}`;

const SHA = "^[a-f0-9]{40}(?:[a-f0-9]{24})?$";
// Literales escritos, como en findings.ts: un `map` sobre una lista pierde el tipo estático de la unión.
const ArtifactSchema = Type.Object({
	contract: Type.Literal(REVIEW_CONTRACT), version: Type.Optional(Type.Integer()),
	repo: Type.String({ maxLength: 200 }), pr: Type.Integer({ minimum: 1 }), headSha: Type.String({ pattern: SHA }), workflowSha: Type.String({ pattern: SHA }),
	correlationId: Type.String({ maxLength: 128 }), runId: Type.Integer({ minimum: 1 }), runAttempt: Type.Integer({ minimum: 1 }),
	state: Type.Union([Type.Literal("complete"), Type.Literal("incomplete"), Type.Literal("error")]),
	verdict: Type.Union([Type.Literal("pass"), Type.Literal("findings"), Type.Literal("unknown")]),
	// Por qué el reviewer no terminó y cuánto corrió (#179): opcionales (un artefacto de antes no los trae) y sin texto libre, un código de la lista cerrada de scripts/review/contract.ts y números.
	reason: Type.Optional(Type.Union([Type.Literal("max_turns"), Type.Literal("undeclared_tool"), Type.Literal("tool_denied"), Type.Literal("incomplete_stop"), Type.Literal("schema"), Type.Literal("aborted"), Type.Literal("sdk_error"), Type.Literal("unknown_verdict"), Type.Literal("revalidation")])),
	turns: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })), maxTurns: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })), durationSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
	findings: Type.Array(Type.Object({
		id: Type.String({ minLength: 1, maxLength: 128 }),
		severity: Type.Union([Type.Literal("critical"), Type.Literal("high"), Type.Literal("medium"), Type.Literal("low"), Type.Literal("unknown")]),
		message: Type.String({ minLength: 1, maxLength: 4000, pattern: "\\S" }),
		path: Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]), line: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
	}), { maxItems: 1000 }),
});
type Artifact = Static<typeof ArtifactSchema>;

/** Lo que dice OMI de cada `reason` del artefacto: un texto fijo por código, nunca algo que traiga el artefacto (es dato). Un código nuevo en el productor sin texto acá lo caza el test de paridad. */
export const REASON_TEXT: Record<NonNullable<Artifact["reason"]>, string> = {
	max_turns: "el reviewer agotó los turnos",
	undeclared_tool: "el reviewer declaró una tool que no tiene permitida",
	tool_denied: "el reviewer intentó usar una tool que no tiene permitida",
	incomplete_stop: "el reviewer se cortó antes de terminar su respuesta",
	schema: "el reviewer no entregó una respuesta válida",
	aborted: "el reviewer se cortó por el tiempo o por una cancelación",
	sdk_error: "el reviewer falló por un error del SDK o del runner",
	unknown_verdict: "el reviewer terminó sin dar un veredicto: dijo unknown",
	revalidation: "el PR cambió mientras se revisaba o no se pudo revalidar al cerrar: el review no se acredita",
};
/** Los turnos del artefacto para un mensaje: « (N de M)» si se sabe el tope y N no lo supera, « (N turnos)» si falta el tope o N lo supera, nada si falta N. Con `max_turns` manda el tope: el SDK puede contar un
 * turno de más al cortar, y «(80 de 80)» dice lo que pasó mejor que «(81)». */
function turnsOf(artifact: Artifact): string {
	const { turns, maxTurns } = artifact;
	const shown = artifact.reason === "max_turns" && maxTurns !== undefined ? Math.min(turns ?? maxTurns, maxTurns) : turns;
	if (shown === undefined) return "";
	return maxTurns !== undefined && shown <= maxTurns ? ` (${shown} de ${maxTurns})` : ` (${shown} ${shown === 1 ? "turno" : "turnos"})`;
}

/** Lo que tiene que decir el artefacto de ese run para valer. */
export interface Expected { repo: string; pr: number; sha: string; correlation: string; runId: number; attempt: number }
export type Checked = { ok: true; artifact: Artifact } | { ok: false; reason: string };
const sha7 = (sha: string) => sha.slice(0, 7);

/** Valida el artefacto contra lo que OMI espera: el contrato, el PR, el HEAD revisado, la correlación y que el review terminó (`state: complete`).
 * Cualquier otra cosa no vale, y dice por qué. Ej.: el artefacto de otro HEAD → «el artefacto revisó otro commit (abc1234, no def5678)». */
export function checkArtifact(raw: unknown, expected: Expected): Checked {
	const contract = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { contract?: unknown }).contract : undefined;
	if (contract !== REVIEW_CONTRACT) return { ok: false, reason: `el artefacto no es de ${REVIEW_CONTRACT}` };
	if (!Value.Check(ArtifactSchema, raw)) return { ok: false, reason: `el artefacto no cumple el formato de ${REVIEW_CONTRACT}` };
	const artifact = raw;
	if (artifact.pr !== expected.pr) return { ok: false, reason: `el artefacto es del PR #${artifact.pr}, no del #${expected.pr}` };
	if (artifact.headSha !== expected.sha) return { ok: false, reason: `el artefacto revisó otro commit (${sha7(artifact.headSha)}, no ${sha7(expected.sha)})` };
	if (artifact.correlationId !== expected.correlation) return { ok: false, reason: "el artefacto es de otra correlación" };
	if (artifact.repo.toLowerCase() !== expected.repo.toLowerCase()) return { ok: false, reason: "el artefacto es de otro repo" };
	if (artifact.runId !== expected.runId || artifact.runAttempt !== expected.attempt) return { ok: false, reason: "el artefacto es de otro run" };
	// Con `reason` el motivo es el concreto, en un texto fijo. Ej.: «el reviewer agotó los turnos (80 de 80)». Sin él (un artefacto de antes), el `state`.
	if (artifact.state !== "complete") return { ok: false, reason: artifact.reason ? `${REASON_TEXT[artifact.reason]}${turnsOf(artifact)}` : `el review no terminó (state: ${artifact.state})` };
	return { ok: true, artifact };
}

/** Los hallazgos del artefacto en el formato de OMI, con el id del lente como fuente: la severidad es la misma, `message` es el texto (con los secretos tapados) y
 * `path` y `line` dicen dónde. Una ruta que no es relativa al repo, o que trae algo con forma de secreto (`safePath` sólo mira su forma), queda sin ubicación: la ubicación
 * se publica tal cual en el comentario de la ronda y en el cuerpo del PR. El id lo pone quien arma la ronda. */
export function artifactFindings(artifact: Pick<Artifact, "findings">, lens: string): RawFinding[] {
	return artifact.findings.map((item) => {
		const shaped = item.path ? safePath(item.path) : undefined, path = shaped && terminalSafe(redact(shaped)) === shaped ? shaped : undefined;
		return { source: lens, severity: item.severity, text: terminalSafe(redact(item.message)).slice(0, 4000), ...(path ? { path, ...(item.line ? { line: item.line } : {}) } : {}) };
	});
}

/** Qué dejó el lente: sus hallazgos (y lo que la ronda tiene que decir de cómo corrió) o por qué no hubo resultado. */
export type WorkflowLensResult = { ok: true; findings: RawFinding[]; notes: string[] } | { ok: false; reason: string };

/** Lo que necesita un lente para una ronda. `base`: el commit de origin/main que fijó el flujo; `clock`, el reloj y los plazos de la espera (los de `session.ci`; los tests los reemplazan). */
export interface WorkflowLensRun {
	runner: Runner; signal: AbortSignal; root: string; repo: string; lens: WorkflowLens;
	flow: number; round: number; pr: number; sha: string; base: string; clock: Pick<CiPolicy, "now" | "sleep" | "pollMs" | "workflowMs" | "workflowFindMs">;
	onRetry?: GitHub["onRetry"];
}

/** Un plazo que se venció: el lente queda sin resultado con este motivo. No es una lectura fallida de las que se toleran. */
class Late extends Error {}

/** Corre una operación de GitHub (`gh`) acotada por `until`, en el reloj de `run.clock`: pasado ese momento se le corta la señal y se deja de esperarla con `Late(late)`, aunque no
 * la mire. Una que termina después del plazo no cuenta: el plazo manda sobre lo que llega tarde. Un corte del flujo tira como siempre, también con la operación colgada: no deja el
 * plazo corriendo detrás. */
async function within<T>(run: WorkflowLensRun, until: number, late: string, work: (g: GitHub) => Promise<T>): Promise<T> {
	const stop = new AbortController(), timeout = new Late(late);
	const checkTime = () => { run.signal.throwIfAborted(); if (stop.signal.aborted || run.clock.now() >= until) throw timeout; };
	checkTime();
	const g: GitHub = {
		runner: run.runner, signal: AbortSignal.any([run.signal, stop.signal]),
		...(run.onRetry ? { onRetry: run.onRetry } : {}),
		sleep: async (ms, signal) => {
			checkTime();
			await run.clock.sleep(Math.min(ms, until - run.clock.now()), signal);
			checkTime();
		},
	};
	let timer: ReturnType<typeof setTimeout> | undefined, onCut: (() => void) | undefined;
	const expired = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { stop.abort(timeout); reject(timeout); }, Math.max(0, until - run.clock.now())); });
	const cut = new Promise<never>((_resolve, reject) => { onCut = () => reject(run.signal.reason); run.signal.addEventListener("abort", onCut, { once: true }); });
	const working = work(g);
	// Si vence el plazo o se corta el flujo, lo que haga `work` después (fallar porque se le cortó la señal) ya no le importa a nadie.
	working.catch(() => {});
	try { return await Promise.race([working, expired, cut]); }
	finally { clearTimeout(timer); if (onCut) run.signal.removeEventListener("abort", onCut); checkTime(); }
}

/** Tolera hasta `READ_FAILURES` fallos de lectura seguidos, no un error definitivo de `gh` ni un plazo vencido (`Late`). */
async function steady<T>(signal: AbortSignal, failures: { count: number }, read: () => Promise<T>): Promise<T | undefined> {
	try { const value = await read(); failures.count = 0; return value; }
	catch (error) { signal.throwIfAborted(); if (error instanceof Late || error instanceof GitHubError || ++failures.count > READ_FAILURES) throw error; return undefined; }
}

/** La conclusión de un run para un mensaje: sólo palabras de GitHub (success, failure, cancelled, timed_out…). */
const concluded = (conclusion: string): string => /^[a-z_]{1,40}$/.test(conclusion) ? conclusion : "algo que no se entiende";

/** Los runs de la lista que son de este disparo: con el `run-name` de su correlación y creados después de él. */
const ours = (listed: readonly WorkflowRun[], title: string, dispatched: number): WorkflowRun[] => listed.filter((item) => item.title === title && item.createdAt >= dispatched - SKEW_MS);
const several = (count: number): string => `aparecieron ${count} runs con la correlación del disparo: no se sabe cuál es`;

/** El run de esta correlación entre los de la lista creados después del disparo. Ninguno al cabo de `workflowFindMs` o más de uno: un texto con el motivo. Cada lectura de la lista tiene el mismo
 * límite: una que no responde no se espera más allá de esa ventana. */
async function findRun(run: WorkflowLensRun, title: string, started: number, dispatched: number, failures: { count: number }): Promise<WorkflowRun | string> {
	const until = started + run.clock.workflowFindMs, late = `el run no apareció en ${minutes(run.clock.workflowFindMs)} min`;
	for (;;) {
		run.signal.throwIfAborted();
		const listed = await steady(run.signal, failures, () => within(run, until, late, (g) => listWorkflowRuns(g, run.root, run.repo, run.lens.path)));
		const mine = ours(listed ?? [], title, dispatched);
		if (mine.length > 1) return several(mine.length);
		if (mine[0]) return mine[0];
		if (run.clock.now() >= until) return late;
		await run.clock.sleep(Math.min(FIND_POLL_MS, run.clock.pollMs), run.signal);
	}
}

/** Espera a que el run termine, hasta `workflowMs` desde el disparo. Vencido el plazo, un texto con el motivo: el run no se cancela (el job ya tiene su `timeout-minutes`) y un artefacto que deje
 * después se ignora. Una lectura que vuelve después del plazo no se acepta, ni siquiera con el run terminado, y una que no responde no se espera más allá de él. */
async function finishedRun(run: WorkflowLensRun, found: WorkflowRun, started: number, failures: { count: number }): Promise<WorkflowRun | string> {
	const deadline = started + run.clock.workflowMs, late = `el run no terminó en ${minutes(run.clock.workflowMs)} min`;
	for (;;) {
		run.signal.throwIfAborted();
		const current = await steady(run.signal, failures, () => within(run, deadline, late, (g) => readWorkflowRun(g, run.root, run.repo, found.id)));
		const now = run.clock.now();
		if (now >= deadline) return late;
		if (current?.status === "completed") return current;
		await run.clock.sleep(Math.max(0, Math.min(run.clock.pollMs, deadline - now)), run.signal);
	}
}

/** Con el run terminado, vuelve a mirar la lista: GitHub puede mostrar un segundo run con la misma correlación después de que ya apareció el primero, y el contrato pide dejar el lente
 * sin resultado si hay más de uno. Un texto con el motivo si el run ya no es el único; undefined si lo es. */
async function stillTheOnly(run: WorkflowLensRun, found: WorkflowRun, title: string, started: number, dispatched: number, failures: { count: number }): Promise<string | undefined> {
	const until = started + run.clock.workflowMs, late = `no se pudo confirmar que el run fuera el único dentro del plazo de ${minutes(run.clock.workflowMs)} min`;
	for (;;) {
		run.signal.throwIfAborted();
		const listed = await steady(run.signal, failures, () => within(run, until, late, (g) => listWorkflowRuns(g, run.root, run.repo, run.lens.path)));
		if (listed) {
			const mine = ours(listed, title, dispatched);
			if (mine.length > 1) return several(mine.length);
			return mine.length === 1 && mine[0]!.id === found.id ? undefined : "el run dejó de aparecer en la lista de GitHub";
		}
		await run.clock.sleep(Math.min(FIND_POLL_MS, run.clock.pollMs), run.signal);
	}
}

/** El `review.json` de un artefacto bajado: sin seguir symlinks, un archivo común y con tope de tamaño. */
async function readReview(directory: string): Promise<unknown> {
	const file = await open(join(directory, "review.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw new Error("el artefacto no trae review.json"); });
	try {
		const entry = await file.stat();
		if (!entry.isFile() || entry.size > MAX_ARTIFACT_BYTES) throw new Error("el artefacto no es un archivo común o es demasiado grande");
		try { return JSON.parse(await file.readFile("utf8")); } catch { throw new Error("el artefacto no es un JSON"); }
	} finally { await file.close(); }
}

/** Corre el lente de workflow en una ronda: dispara, encuentra el run, lo espera, baja el artefacto y lo valida. Todo fallo (el disparo, el run que no aparece o
 * aparece dos veces, uno que termina en rojo o no termina a tiempo, un artefacto de otro HEAD) es `ok: false` con su motivo. Sólo un corte del flujo tira.
 * El artefacto se baja también si el run terminó en rojo: el workflow lo sube siempre (`if: always()`) y termina en `failure` con cualquier `state` que no sea `complete` (un diff con un binario o
 * un archivo sensible, más de 300 KB, un veredicto `unknown`). Así el motivo dice lo que pasó de verdad. Sin artefacto, el motivo es el del run. Un run en rojo nunca da resultado. */
export async function runWorkflowLens(run: WorkflowLensRun): Promise<WorkflowLensResult> {
	const correlation = correlationOf(run.flow, run.round, run.lens.id), title = runTitle(run.pr, correlation), failures = { count: 0 };
	let directory: string | undefined;
	try {
		const started = run.clock.now(), dispatched = Date.now();
		// El disparo, igual que cada operación que sigue, tiene su plazo: una que no responde deja el lente sin resultado y no la ronda esperando.
		await within(run, started + run.clock.workflowFindMs, `GitHub no respondió al disparar el workflow en ${minutes(run.clock.workflowFindMs)} min`,
			(g) => dispatchWorkflow(g, run.root, run.repo, run.lens.path, DISPATCH_REF, { pr: String(run.pr), sha: run.sha, correlation_id: correlation }));
		const found = await findRun(run, title, started, dispatched, failures);
		if (typeof found === "string") return { ok: false, reason: found };
		const done = await finishedRun(run, found, started, failures);
		if (typeof done === "string") return { ok: false, reason: done };
		const red = done.conclusion === "success" ? undefined : `el run terminó en ${concluded(done.conclusion)}`;
		const another = await stillTheOnly(run, found, title, started, dispatched, failures);
		if (another) return { ok: false, reason: another };
		const attempt = done.attempt ?? 1;
		directory = await mkdtemp(join(tmpdir(), "omi-flow-review-"));
		const saved = directory;
		let raw: unknown;
		try {
			await within(run, started + run.clock.workflowMs, `GitHub no entregó el artefacto dentro del plazo de ${minutes(run.clock.workflowMs)} min`,
				(g) => downloadArtifact(g, run.root, run.repo, found.id, `${REVIEW_CONTRACT}-${correlation}-${found.id}-${attempt}`, saved));
			raw = await readReview(saved);
		} catch (error) {
			// Un run en rojo puede no haber dejado artefacto (o dejado uno ilegible): el motivo es el del run. Con el run en verde, que falte es el problema.
			run.signal.throwIfAborted();
			if (red === undefined) throw error;
			return { ok: false, reason: red };
		}
		const checked = checkArtifact(raw, { repo: run.repo, pr: run.pr, sha: run.sha, correlation, runId: found.id, attempt });
		// Con el run en rojo no hay resultado, y el motivo suma lo que dice el artefacto, su `state` incluido. Ej.: «el run terminó en failure: el review no terminó (state: incomplete)».
		if (red !== undefined) return { ok: false, reason: checked.ok ? red : `${red}: ${checked.reason}` };
		if (!checked.ok) return { ok: false, reason: checked.reason };
		const { artifact } = checked;
		// `workflow_dispatch` pide una rama, no un SHA: si el workflow que corrió no es el de la base fijada del flujo, la ronda lo dice, pero el resultado vale.
		const notes = artifact.workflowSha === run.base ? [] : [`corrió con el workflow de ${sha7(artifact.workflowSha)}, no con el de la base fijada del flujo (${sha7(run.base)})`];
		return { ok: true, findings: artifactFindings(artifact, run.lens.id), notes };
	} catch (error) {
		run.signal.throwIfAborted();
		return { ok: false, reason: shorten(terminalSafe(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim() || "error", 300) };
	} finally {
		if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
	}
}
