// Lo que OMI hace por su cuenta en un flujo (#133): arrancarlo (issue, base fijada, flow.json, worktree), avanzar de step
// en step, pedir confirmación cuando `auto` es false y abrir el PR draft. El trabajo del Implementador corre como un turno
// de la sesión; cuando lo cierra con omi_flow_done, la extensión vuelve a llamar a `drive`.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseFlowConfig, defaultFlowConfig, type FlowStep } from "../../flow/config.ts";
import { green, runCommands, runLines } from "../../flow/gates.ts";
import { assertBranch, carryChanges, changedFiles, ensureWorktree, fetchBase, flowBranch, flowWorktreePath, headOf, pushBranch, readFlowFile, remoteHead } from "../../flow/git.ts";
import { createDraftPullRequest, createIssue, findPullRequest, readIssue, repoOf } from "../../flow/github.ts";
import { pullRequestBody } from "../../flow/pr-body.ts";
import { readFlowState, updateFlowState, type FlowState } from "../../flow/state.ts";
import { moveOn, stepOf, stepRun } from "../../flow/steps.ts";
import { readGit } from "../workspace/data.ts";
import { FLOW_MESSAGE, implementationKickoff, statusText } from "./prompts.ts";
import type { FlowSession } from "./session.ts";

export type FlowRequest = { issue: number } | { text: string };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Avanza el flujo en segundo plano, uno a la vez. Un fallo pausa con el motivo; `/omi-flow` reintenta ese step. */
export function drive(session: FlowSession, ctx: ExtensionContext): void {
	if (session.driving || !session.isAlive()) return;
	const controller = session.controller = new AbortController();
	session.driving = (async () => {
		try { await advance(session, ctx, controller.signal); }
		catch (error) { if (!controller.signal.aborted && session.state?.status === "running") await session.pause(ctx, message(error)).catch(() => {}); }
		finally { session.driving = undefined; session.hostBusy = false; }
	})();
}

/** Arranca un flujo nuevo, o retoma el que ya tiene ese issue. */
export async function begin(session: FlowSession, ctx: ExtensionContext, request: FlowRequest): Promise<void> {
	const signal = (session.controller = new AbortController()).signal, git = { runner: session.runner, signal }, gh = git;
	const snapshot = await readGit(ctx.cwd, signal);
	if (!snapshot) throw new Error("OMI Flow trabaja sobre un repo Git: abrí OMI dentro de uno.");
	const commonDir = await realpath(snapshot.commonDir), root = snapshot.root;
	const repo = await repoOf(gh, root);
	const issue = "issue" in request ? await readIssue(gh, root, repo, request.issue) : await createIssue(gh, root, repo, request.text);
	const existing = await readFlowState(commonDir, issue.number);
	if (existing) { await resume(session, ctx, existing); return; }
	ctx.ui.notify(`Flujo #${issue.number} · ${issue.title}\nTrayendo origin/main…`, "info");
	const base = await fetchBase(git, root);
	const configFile = await readFlowFile(git, root, base);
	const config = configFile === null ? defaultFlowConfig() : parseFlowConfig(configFile);
	const now = session.now();
	const state = await updateFlowState(commonDir, issue.number, undefined, () => ({
		version: 1, id: randomUUID(), revision: 0, repo, issue, base: { commit: base }, configFile, mainRoot: snapshot.mainRoot, commonDir,
		worktree: flowWorktreePath(snapshot.mainRoot, issue.number), branch: flowBranch(issue.number, issue.title), prepared: false,
		status: "running", step: config.steps[0]!.id, stage: "pending", attempts: 0, baseline: [], gates: [], indications: [], skipped: [],
		owner: session.owner(ctx), createdAt: now, updatedAt: now,
	}));
	await resume(session, ctx, state, root);
}

/** Retoma un flujo: lo prepara si hace falta, lo toma para este proceso, ata la sesión y lo avanza. */
export async function resume(session: FlowSession, ctx: ExtensionContext, state: FlowState, carryFrom?: string): Promise<void> {
	if (state.status === "done") { ctx.ui.notify(statusText(state), "info"); return; }
	const foreign = session.foreignOwner(state, ctx);
	if (foreign) throw new Error(`El flujo #${state.issue.number} corre en ${foreign}. Seguilo ahí, o cerralo y volvé a /omi-flow #${state.issue.number}.`);
	session.state = state;
	if (!state.prepared) {
		try { await prepare(session, ctx, carryFrom); }
		catch (error) {
			await session.save((s) => { s.status = "paused"; s.reason = message(error).slice(0, 4000); delete s.owner; });
			session.state = undefined;
			throw new Error(`${message(error)}\nEl flujo #${state.issue.number} quedó pausado; /omi-flow #${state.issue.number} lo reintenta.`, { cause: error });
		}
	}
	const owner = session.owner(ctx);
	const taken = await session.save((s) => { s.status = "running"; delete s.reason; s.owner = owner; });
	session.bind(ctx, taken);
	drive(session, ctx);
}

/** El worktree desde la base fijada, en la rama del flujo, con los cambios sin commitear del repo principal. */
async function prepare(session: FlowSession, ctx: ExtensionContext, carryFrom: string | undefined): Promise<void> {
	const state = session.current(), git = { runner: session.runner, signal: session.controller.signal };
	const worktree = await ensureWorktree(git, state.mainRoot, { path: state.worktree, branch: state.branch, base: state.base.commit });
	const carried = carryFrom ? await carryChanges(git, carryFrom, worktree, `omi-flow #${state.issue.number}`) : [];
	await session.save((s) => { s.prepared = true; s.worktree = worktree; });
	ctx.ui.notify([`Flujo #${state.issue.number} · worktree ${worktree} · rama ${state.branch}`,
		carried.length ? `Llevé ${carried.length} ${carried.length === 1 ? "archivo sin commitear" : "archivos sin commitear"} del repo principal al worktree: ${carried.slice(0, 5).join(", ")}${carried.length > 5 ? "…" : ""}. En el repo principal ya no están.` : ""].filter(Boolean).join("\n"), carried.length ? "warning" : "info");
}

async function advance(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	for (;;) {
		signal.throwIfAborted();
		const state = session.current();
		if (state.status === "done") { await finish(session, ctx); return; }
		if (state.status !== "running") return;
		const config = session.config(), step = stepOf(config, state.step), run = stepRun(step);
		if (run.kind === "skip") {
			await session.save((s) => { s.skipped.push({ step: step.id, reason: run.reason }); moveOn(s, config); });
			ctx.ui.notify(`Flujo #${state.issue.number} · ${step.id} salteado: ${run.reason}.`, "info");
		} else if (run.kind === "pass") await session.save((s) => moveOn(s, config));
		else if (step.id === "implementation") { await implementation(session, ctx, step, signal); return; }
		else if (!await openPullRequest(session, ctx, step, signal)) return;
	}
}

async function finish(session: FlowSession, ctx: ExtensionContext): Promise<void> {
	const state = session.current();
	ctx.ui.notify(`${statusText(state)}\nLa sesión vuelve al repo principal; el worktree queda hasta el merge.`, "info");
	await session.unbind(ctx);
}

type Choice = "Seguir" | "Comentar" | "Pausar";
/** Con `auto: false`, la persona decide sin cortar el flujo. Comentar sigue con su indicación; cerrar el diálogo pausa. */
async function confirm(session: FlowSession, ctx: ExtensionContext, step: string, title: string, options: Choice[], signal: AbortSignal): Promise<boolean> {
	if (!ctx.hasUI) { await session.pause(ctx, `${step} pide confirmación y esta sesión no tiene pantalla`); return false; }
	for (;;) {
		const choice = await ctx.ui.select(title, options, { signal });
		signal.throwIfAborted();
		if (choice === "Seguir") return true;
		if (choice === "Comentar") {
			const text = (await ctx.ui.input("Tu indicación para el step", "Ej.: sí, pero sin tocar la API", { signal }))?.trim();
			signal.throwIfAborted();
			if (!text) continue;
			await session.save((s) => { s.indications.push({ at: session.now(), step, text: text.slice(0, 8000), delivered: false }); });
			return true;
		}
		await session.pause(ctx, choice === "Pausar" ? "Pausado por la persona" : "Se cerró la confirmación sin elegir");
		return false;
	}
}

/** `implementation`: setup y gates antes de tocar código, y el turno pasa al Implementador. */
async function implementation(session: FlowSession, ctx: ExtensionContext, step: FlowStep, signal: AbortSignal): Promise<void> {
	let state = session.current();
	const resumed = state.stage === "working";
	if (!resumed) {
		if (!step.settings.auto && !await confirm(session, ctx, "implementation", `Implementación · issue #${state.issue.number}\n${state.issue.title}\n¿Implemento el pedido?`, ["Seguir", "Comentar", "Pausar"], signal)) return;
		session.hostBusy = true;
		const checkout = { root: state.worktree, commonDir: state.commonDir }, deps = { ...session.gates, now: session.now, onCommand: (command: string, owner?: string) => ctx.ui.setStatus("omi-flow", `Flow #${state.issue.number} · ${owner ? `esperando turno de checks (${owner})` : command}`) };
		const setup = await runCommands(checkout, step.settings.setup ?? [], "setup", signal, deps);
		if (!green(setup)) { await session.pause(ctx, `El setup falló:\n${runLines(setup).join("\n")}\n${setup.at(-1)?.output.slice(-1500) ?? ""}`); return; }
		const baseline = await runCommands(checkout, step.settings.gates ?? [], "gate", signal, deps);
		state = await session.save((s) => { s.stage = "working"; s.attempts = 0; s.baseline = baseline; });
		session.hostBusy = false;
	}
	const model = await session.enterImplementer(ctx);
	ctx.ui.notify(`Flujo #${state.issue.number} · implementation · ${model}`, "info");
	const kickoff = implementationKickoff(state, session.config(), resumed);
	// Lo que la persona escribió antes (Comentar, o mientras OMI corría el setup) le llega a este step.
	await session.save((s) => { for (const i of s.indications) if (!i.delivered) { i.delivered = true; i.step = "implementation"; } });
	session.pi.sendMessage({ customType: FLOW_MESSAGE, content: kickoff, display: true }, { triggerTurn: true });
}

/** `pr`: push del commit con los gates en verde y PR draft con `Closes #N`. Si la rama ya tiene PR, lo reusa. */
async function openPullRequest(session: FlowSession, ctx: ExtensionContext, step: FlowStep, signal: AbortSignal): Promise<boolean> {
	let state = session.current();
	const commit = state.commit;
	if (!commit) { await session.pause(ctx, "No hay un commit de implementation para publicar"); return false; }
	if (!step.settings.auto && !await confirm(session, ctx, "pr", `PR draft · issue #${state.issue.number}\nGates en verde · ${commit.sha.slice(0, 7)} ${commit.message}\n¿Abro el PR draft?`, ["Seguir", "Pausar"], signal)) return false;
	session.hostBusy = true;
	const git = { runner: session.runner, signal };
	await assertBranch(git, state.worktree, state.branch);
	if ((await changedFiles(git, state.worktree)).length) { await session.pause(ctx, "El worktree tiene cambios sin commitear: commitealos o descartalos y seguí con /omi-flow"); return false; }
	const head = await headOf(git, state.worktree);
	if (head !== commit.sha) { await session.pause(ctx, `El worktree avanzó a ${head.slice(0, 12)} después de que pasaron los gates sobre ${commit.sha.slice(0, 12)}. Volvé a ese commit y seguí con /omi-flow.`); return false; }
	ctx.ui.setStatus("omi-flow", `Flow #${state.issue.number} · pr · publicando`);
	let pr = await findPullRequest(git, state.worktree, state.repo, state.branch);
	if (pr?.state !== "MERGED" && await remoteHead(git, state.worktree, state.branch) !== head) await pushBranch(git, state.worktree, head, state.branch);
	if (!pr) pr = await createDraftPullRequest(git, state.worktree, state.repo, { branch: state.branch, title: commit.message, body: pullRequestBody(state) });
	const opened = pr;
	state = await session.save((s) => { s.pr = { number: opened.number, url: opened.url }; moveOn(s, session.config(s)); });
	ctx.ui.notify(`Flujo #${state.issue.number} · PR draft #${opened.number}: ${opened.url}`, "info");
	session.hostBusy = false;
	return true;
}
