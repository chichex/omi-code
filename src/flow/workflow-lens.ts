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
import { minutes, type CiPolicy } from "./ci-wait.ts";
import type { FlowStep } from "./config.ts";
import { redact, safePath, type RawFinding } from "./findings.ts";
import { downloadArtifact, dispatchWorkflow, listWorkflowRuns, readWorkflowRun, type GitHub, type WorkflowRun } from "./github.ts";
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
/** Hasta cuándo se espera cada run, desde el disparo (el job tiene `timeout-minutes: 20`) y cuánto de eso se le da a GitHub para mostrarlo en la lista. */
export const WORKFLOW_LIMIT_MS = 25 * 60_000;
export const WORKFLOW_FIND_MS = 2 * 60_000;
/** Cada cuánto se mira la lista mientras el run no aparece: un run nuevo se ve en unos segundos. */
const FIND_POLL_MS = 5_000;
/** El reloj de GitHub y el de esta máquina pueden diferir unos segundos: un run creado hasta este margen antes del disparo todavía cuenta como posterior. */
const SKEW_MS = 60_000;
/** Lecturas de GitHub que fallan seguidas antes de rendirse: GitHub falla de a ratos y la siguiente lectura sale. */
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
	findings: Type.Array(Type.Object({
		id: Type.String({ minLength: 1, maxLength: 128 }),
		severity: Type.Union([Type.Literal("critical"), Type.Literal("high"), Type.Literal("medium"), Type.Literal("low"), Type.Literal("unknown")]),
		message: Type.String({ minLength: 1, maxLength: 4000, pattern: "\\S" }),
		path: Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]), line: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
	}), { maxItems: 1000 }),
});
type Artifact = Static<typeof ArtifactSchema>;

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
	if (artifact.state !== "complete") return { ok: false, reason: `el review no terminó (state: ${artifact.state})` };
	return { ok: true, artifact };
}

/** Los hallazgos del artefacto en el formato de OMI, con el id del lente como fuente: la severidad es la misma, `message` es el texto (con los secretos tapados) y
 * `path` y `line` dicen dónde (una ruta que no es relativa al repo queda sin ubicación). El id lo pone quien arma la ronda. */
export function artifactFindings(artifact: Pick<Artifact, "findings">, lens: string): RawFinding[] {
	return artifact.findings.map((item) => {
		const path = item.path ? safePath(item.path) : undefined;
		return { source: lens, severity: item.severity, text: terminalSafe(redact(item.message)).slice(0, 4000), ...(path ? { path, ...(item.line ? { line: item.line } : {}) } : {}) };
	});
}

/** Qué dejó el lente: sus hallazgos (y lo que la ronda tiene que decir de cómo corrió) o por qué no hubo resultado. */
export type WorkflowLensResult = { ok: true; findings: RawFinding[]; notes: string[] } | { ok: false; reason: string };

/** Lo que necesita un lente para una ronda. `base`: el commit de origin/main que fijó el flujo; `clock`, el reloj de la espera del CI (los tests lo reemplazan). */
export interface WorkflowLensRun {
	runner: Runner; signal: AbortSignal; root: string; repo: string; lens: WorkflowLens;
	flow: number; round: number; pr: number; sha: string; base: string; clock: Pick<CiPolicy, "now" | "sleep" | "pollMs">;
}

/** Una lectura de GitHub que tolera unos fallos seguidos: devuelve undefined y la espera sigue; pasados `READ_FAILURES`, tira el error de la última. */
async function steady<T>(signal: AbortSignal, failures: { count: number }, read: () => Promise<T>): Promise<T | undefined> {
	try { const value = await read(); failures.count = 0; return value; }
	catch (error) { signal.throwIfAborted(); if (++failures.count > READ_FAILURES) throw error; return undefined; }
}

/** La conclusión de un run para un mensaje: sólo palabras de GitHub (success, failure, cancelled, timed_out…). */
const concluded = (conclusion: string): string => /^[a-z_]{1,40}$/.test(conclusion) ? conclusion : "algo que no se entiende";

/** El run de esta correlación entre los de la lista creados después del disparo. Ninguno al cabo de `WORKFLOW_FIND_MS` o más de uno: un texto con el motivo. */
async function findRun(run: WorkflowLensRun, g: GitHub, title: string, started: number, dispatched: number, failures: { count: number }): Promise<WorkflowRun | string> {
	for (;;) {
		run.signal.throwIfAborted();
		const listed = await steady(run.signal, failures, () => listWorkflowRuns(g, run.root, run.repo, run.lens.path));
		const mine = (listed ?? []).filter((item) => item.title === title && item.createdAt >= dispatched - SKEW_MS);
		if (mine.length > 1) return `aparecieron ${mine.length} runs con la correlación del disparo: no se sabe cuál es`;
		if (mine[0]) return mine[0];
		if (run.clock.now() - started >= WORKFLOW_FIND_MS) return `el run no apareció en ${minutes(WORKFLOW_FIND_MS)} min`;
		await run.clock.sleep(Math.min(FIND_POLL_MS, run.clock.pollMs), run.signal);
	}
}

/** Espera a que el run termine, hasta `WORKFLOW_LIMIT_MS` desde el disparo. Vencido el plazo, un texto con el motivo: el run no se cancela (el job ya tiene su
 * `timeout-minutes`) y un artefacto que deje después se ignora. */
async function finishedRun(run: WorkflowLensRun, g: GitHub, found: WorkflowRun, started: number, failures: { count: number }): Promise<WorkflowRun | string> {
	const deadline = started + WORKFLOW_LIMIT_MS;
	for (;;) {
		run.signal.throwIfAborted();
		const current = await steady(run.signal, failures, () => readWorkflowRun(g, run.root, run.repo, found.id));
		if (current?.status === "completed") return current;
		const now = run.clock.now();
		if (now >= deadline) return `el run no terminó en ${minutes(WORKFLOW_LIMIT_MS)} min`;
		await run.clock.sleep(Math.max(0, Math.min(run.clock.pollMs, deadline - now)), run.signal);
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
 * aparece dos veces, uno que termina en rojo o no termina a tiempo, un artefacto de otro HEAD) es `ok: false` con su motivo. Sólo un corte del flujo tira. */
export async function runWorkflowLens(run: WorkflowLensRun): Promise<WorkflowLensResult> {
	const g: GitHub = { runner: run.runner, signal: run.signal }, correlation = correlationOf(run.flow, run.round, run.lens.id), title = runTitle(run.pr, correlation);
	const failures = { count: 0 };
	let directory: string | undefined;
	try {
		const started = run.clock.now(), dispatched = Date.now();
		await dispatchWorkflow(g, run.root, run.repo, run.lens.path, DISPATCH_REF, { pr: String(run.pr), sha: run.sha, correlation_id: correlation });
		const found = await findRun(run, g, title, started, dispatched, failures);
		if (typeof found === "string") return { ok: false, reason: found };
		const done = await finishedRun(run, g, found, started, failures);
		if (typeof done === "string") return { ok: false, reason: done };
		if (done.conclusion !== "success") return { ok: false, reason: `el run terminó en ${concluded(done.conclusion)}` };
		const attempt = done.attempt ?? 1;
		directory = await mkdtemp(join(tmpdir(), "omi-flow-review-"));
		await downloadArtifact(g, run.root, run.repo, found.id, `${REVIEW_CONTRACT}-${correlation}-${found.id}-${attempt}`, directory);
		const checked = checkArtifact(await readReview(directory), { repo: run.repo, pr: run.pr, sha: run.sha, correlation, runId: found.id, attempt });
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
