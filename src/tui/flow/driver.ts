// Lo que OMI hace por su cuenta en un flujo (#133): arrancarlo (issue, base fijada, flow.json, worktree), avanzar de step
// en step, pedir confirmación cuando `auto` es false (salvo el step que ya tiene el sí de la persona, #145), abrir el PR
// draft, mergearlo y, al terminar, borrar el worktree. El trabajo del Implementador corre como un turno de la sesión; cuando
// lo cierra con omi_flow_done, la extensión vuelve a llamar a `drive`.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseFlowConfig, defaultFlowConfig, type FlowStep } from "../../flow/config.ts";
import { green, runCommands, runLines } from "../../flow/gates.ts";
import { listed, minutes, waitForCi } from "../../flow/ci-wait.ts";
import { assertBranch, carryChanges, changedFiles, ensureWorktree, fetchBase, flowBranch, flowWorktreePath, headOf, pushBranch, readFlowFile, remoteHead, removeWorktree } from "../../flow/git.ts";
import { createDraftPullRequest, createIssue, findPullRequest, markReady, mergePull, readIssue, readPull, repoOf, type PullView } from "../../flow/github.ts";
import { pullRequestBody } from "../../flow/pr-body.ts";
import { assertSameRepo, type FlowRequest } from "../../flow/request.ts";
import { readFlowState, updateFlowState, type FlowState } from "../../flow/state.ts";
import { moveOn, stepOf, stepRun } from "../../flow/steps.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { readGit } from "../workspace/data.ts";
import { FLOW_MESSAGE, implementationKickoff, statusText } from "./prompts.ts";
import type { FlowSession } from "./session.ts";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Avanza el flujo en segundo plano, uno a la vez. Un fallo pausa con el motivo; `/omi-flow` reintenta ese step.
 * requested: lo pidió la persona con /omi-flow, así que el primer step que hace algo no pregunta aunque tenga `auto: false`. */
export function drive(session: FlowSession, ctx: ExtensionContext, requested = false): void {
	if (!session.isAlive()) return;
	// Uno que se cortó todavía puede estar cerrando: el nuevo arranca cuando termine, así el flujo no queda corriendo sin nadie.
	if (session.driving) { if (session.controller.signal.aborted) void session.driving.then(() => drive(session, ctx, requested)); return; }
	const controller = session.controller = new AbortController();
	session.driving = (async () => {
		try { await advance(session, ctx, controller.signal, requested); }
		catch (error) {
			if (controller.signal.aborted || session.state?.status !== "running") return;
			try { await session.pause(ctx, message(error)); }
			catch (failure) { ctx.ui.notify(`El flujo #${session.state.issue.number} falló (${message(error)}) y no se pudo guardar la pausa: ${message(failure)}`, "error"); }
		}
		finally { session.driving = undefined; session.working(ctx, undefined); }
	})();
}

/** Arranca un flujo nuevo, o retoma el que ya tiene ese issue. */
export async function begin(session: FlowSession, ctx: ExtensionContext, request: FlowRequest): Promise<void> {
	const signal = (session.controller = new AbortController()).signal, git = { runner: session.runner, signal }, gh = git;
	const snapshot = await readGit(ctx.cwd, signal);
	if (!snapshot) throw new Error("OMI Flow trabaja sobre un repo Git: abrí OMI dentro de uno.");
	const commonDir = await realpath(snapshot.commonDir), root = snapshot.root;
	// El link de otro repo no toma ni retoma nada: el número sería de otro issue.
	let repo = "issue" in request && request.repo ? await repoOf(gh, root) : undefined;
	if (repo) assertSameRepo(request, repo);
	// Un flujo que ya existe se retoma (o muestra su estado) sin pedir el issue: uno terminado tiene el issue cerrado.
	if ("issue" in request) {
		const existing = await readFlowState(commonDir, request.issue);
		if (existing) { await resume(session, ctx, existing); return; }
	}
	repo ??= await repoOf(gh, root);
	// La base y el flow.json se validan antes de crear un issue: si fallan, no queda un issue huérfano.
	ctx.ui.notify("Trayendo origin/main…", "info");
	const base = await fetchBase(git, root);
	const configFile = await readFlowFile(git, root, base);
	const config = configFile === null ? defaultFlowConfig() : parseFlowConfig(configFile);
	const issue = "issue" in request ? await readIssue(gh, root, repo, request.issue) : await createIssue(gh, root, repo, request.text);
	ctx.ui.notify(`Flujo #${issue.number} · ${issue.title}`, "info");
	const now = session.now();
	const state = await updateFlowState(commonDir, issue.number, undefined, () => ({
		version: 1, id: randomUUID(), revision: 0, repo, issue, base: { commit: base }, configFile, mainRoot: snapshot.mainRoot, commonDir,
		worktree: flowWorktreePath(snapshot.mainRoot, issue.number), branch: flowBranch(issue.number, issue.title), prepared: false,
		status: "running", step: config.steps[0]!.id, stage: "pending", attempts: 0, baseline: [], gates: [], indications: [], skipped: [],
		owner: session.owner(ctx), createdAt: now, updatedAt: now,
	}));
	// Un flujo nuevo es lo que pidió la persona: el primer step que hace algo no le pregunta.
	await resume(session, ctx, state, root, true);
}

/** Las pausas que salen de la pregunta de un step: retomar con /omi-flow es el sí a esa pregunta. */
const PAUSED_BY_PERSON = "Pausado por la persona", CLOSED_QUESTION = "Se cerró la confirmación sin elegir", NO_SCREEN = "pide confirmación y esta sesión no tiene pantalla";
const pausedAtQuestion = (state: FlowState) => state.reason === PAUSED_BY_PERSON || state.reason === CLOSED_QUESTION || state.reason?.endsWith(NO_SCREEN) === true;

/** Retoma un flujo: lo prepara si hace falta, lo toma para este proceso, ata la sesión y lo avanza. Sólo lo llama un
 * /omi-flow de la persona. requested: ese /omi-flow es el sí al step donde sigue; por defecto, sólo si la pausa salió de su
 * pregunta. Si el step se pausó antes de preguntar (un error al leer el PR, un Esc), pregunta igual (#146). */
export async function resume(session: FlowSession, ctx: ExtensionContext, state: FlowState, carryFrom?: string, requested = pausedAtQuestion(state)): Promise<void> {
	if (state.status === "done") {
		// Un flujo que terminó mientras se pausaba puede seguir atado a la sesión: se suelta, como al terminar.
		if (session.state?.id === state.id) await session.unbind(ctx);
		ctx.ui.notify(statusText(state), "info");
		// Un corte entre guardar el final y borrar el worktree lo dejó: se borra ahora, con el mismo cuidado.
		const left = ended(state) ? await cleanup(session, state) : undefined;
		if (left?.removed) ctx.ui.notify(`Borré el worktree que había quedado: ${state.worktree}`, "info");
		if (left?.warning) ctx.ui.notify(left.warning, "warning");
		return;
	}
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
	drive(session, ctx, requested);
}

/** El worktree desde la base fijada, en la rama del flujo, con los cambios sin commitear del repo principal. */
async function prepare(session: FlowSession, ctx: ExtensionContext, carryFrom: string | undefined): Promise<void> {
	const state = session.current(), git = { runner: session.runner, signal: session.controller.signal };
	const worktree = await ensureWorktree(git, state.mainRoot, { path: state.worktree, branch: state.branch, base: state.base.commit });
	const carried = carryFrom ? await carryChanges(git, carryFrom, worktree, `omi-flow #${state.issue.number}`) : [];
	await session.save((s) => { s.prepared = true; s.worktree = worktree; });
	ctx.ui.notify([`Flujo #${state.issue.number} · worktree ${worktree} · rama ${state.branch}`,
		carried.length ? `Llevé ${carried.length} ${carried.length === 1 ? "archivo sin commitear" : "archivos sin commitear"} del repo principal al worktree: ${terminalSafe(carried.slice(0, 10).join(", "))}${carried.length > 10 ? "…" : ""}. En el repo principal ya no están; si quedan en el worktree, entran en el commit y el PR del flujo.` : ""].filter(Boolean).join("\n"), carried.length ? "warning" : "info");
}

async function advance(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, requested: boolean): Promise<void> {
	for (;;) {
		signal.throwIfAborted();
		const state = session.current();
		if (state.status === "done") { await finish(session, ctx); return; }
		if (state.status !== "running") return;
		const config = session.config(), step = stepOf(config, state.step), run = stepRun(step);
		if (run.kind === "skip") {
			await session.save((s) => { s.skipped.push({ step: step.id, reason: run.reason }); moveOn(s, config); });
			ctx.ui.notify(`Flujo #${state.issue.number} · ${step.id} salteado: ${run.reason}.`, "info");
			continue;
		}
		if (run.kind === "pass") { await session.save((s) => moveOn(s, config)); continue; }
		// El sí de la persona a un step con `auto: false` es su Seguir, o el /omi-flow que lo pidió. Vale para el primer step
		// que hace algo, y se guarda: reintentar un fallo de ese step no vuelve a preguntar. Los que siguen preguntan.
		const ask = !step.settings.auto && !requested && state.approved !== step.id;
		if (!step.settings.auto && !ask && state.approved !== step.id) await session.save((s) => { s.approved = step.id; });
		requested = false;
		if (step.id === "implementation") { await implementation(session, ctx, step, ask, signal); return; }
		if (step.id === "merge") { if (!await mergePullRequest(session, ctx, step, ask, signal)) return; }
		else if (!await openPullRequest(session, ctx, step, ask, signal)) return;
	}
}

/** El flujo terminó con el PR mergeado o cerrado: su worktree ya no espera nada. */
const ended = (state: FlowState) => state.merge !== undefined || state.pr?.closed === true;

/** La sesión vuelve al repo principal. Si el PR ya se mergeó o se cerró, borra el worktree; sin `merge` en el flujo, queda. */
async function finish(session: FlowSession, ctx: ExtensionContext): Promise<void> {
	const state = session.current();
	await session.unbind(ctx);
	if (!ended(state)) { ctx.ui.notify(`${statusText(state)}\nLa sesión volvió al repo principal; el worktree queda.`, "info"); return; }
	const left = await cleanup(session, state);
	ctx.ui.notify(`${statusText(state)}\nLa sesión volvió al repo principal${left.removed ? ` y borré el worktree ${state.worktree}; la rama ${state.branch} queda.` : "."}`, "info");
	if (left.warning) ctx.ui.notify(left.warning, "warning");
}

/** Borra el worktree del flujo si sólo tiene lo del flujo. Lo que dejaron el setup y los gates no cuenta como cambio de la
 * persona; cualquier otra cosa lo deja en su lugar, con un aviso y la ruta. */
async function cleanup(session: FlowSession, state: FlowState): Promise<{ removed: boolean; warning?: string }> {
	// Sin señal: el flujo ya se soltó y su controller está cortado.
	try {
		const { removed, foreign } = await removeWorktree({ runner: session.runner }, state.mainRoot, { path: state.worktree, branch: state.branch, ignore: state.artifacts ?? [] });
		if (!foreign.length) return { removed };
		const files = terminalSafe(foreign.slice(0, 10).join(", ")) + (foreign.length > 10 ? "…" : "");
		return { removed, warning: `No borré el worktree ${state.worktree}: tiene cambios que no son del flujo (${files}). Revisalos; para borrarlo, git worktree remove --force ${state.worktree}` };
	} catch (error) { return { removed: false, warning: `No se pudo borrar el worktree ${state.worktree}: ${message(error)}` }; }
}

type Choice = "Seguir" | "Comentar" | "Pausar";
/** Con `auto: false`, la persona decide sin cortar el flujo. Comentar sigue con su indicación; cerrar el diálogo pausa. Mientras
 * pregunta, el panel de trabajo se baja: la pregunta es lo que espera a la persona. */
async function confirm(session: FlowSession, ctx: ExtensionContext, step: string, title: string, options: Choice[], signal: AbortSignal): Promise<boolean> {
	if (!ctx.hasUI) { await session.pause(ctx, `${step} ${NO_SCREEN}`); return false; }
	// El flujo esperó la respuesta: lo que sigue arranca su reloj de cero.
	const yes = await session.withoutPanel(ctx, () => choose(session, ctx, step, title, options, signal), true);
	if (yes) await session.save((s) => { s.approved = step; });
	return yes;
}
async function choose(session: FlowSession, ctx: ExtensionContext, step: string, title: string, options: Choice[], signal: AbortSignal): Promise<boolean> {
	for (;;) {
		// Pudo esperar en la fila detrás del campo de c mientras la persona soltaba el flujo.
		signal.throwIfAborted();
		const choice = await ctx.ui.select(title, options, { signal });
		signal.throwIfAborted();
		if (choice === "Seguir") return true;
		if (choice === "Comentar") {
			const text = (await ctx.ui.input("Tu indicación para el step (también va en el cuerpo del PR)", "Ej.: sí, pero sin tocar la API", { signal }))?.trim();
			signal.throwIfAborted();
			if (!text) continue;
			await session.save((s) => { s.indications.push({ at: session.now(), step, text: text.slice(0, 8000), delivered: false }); });
			return true;
		}
		await session.pause(ctx, choice === "Pausar" ? PAUSED_BY_PERSON : CLOSED_QUESTION);
		return false;
	}
}

/** `implementation`: setup y gates antes de tocar código, y el turno pasa al Implementador. */
async function implementation(session: FlowSession, ctx: ExtensionContext, step: FlowStep, ask: boolean, signal: AbortSignal): Promise<void> {
	let state = session.current();
	const resumed = state.stage === "working";
	if (!resumed) {
		if (ask && !await confirm(session, ctx, "implementation", `Implementación · issue #${state.issue.number}\n${state.issue.title}\n¿Implemento el pedido?`, ["Seguir", "Comentar", "Pausar"], signal)) return;
		// Setup y gates de base pueden tardar minutos: cada comando se ve en el chat y en el pie, no sólo en la línea de estado.
		const total = (step.settings.setup ?? []).length + (step.settings.gates ?? []).length;
		// El panel, con sus teclas, sólo está en la TUI; en RPC y JSON lo escrito se sigue anotando.
		const keys = ctx.hasUI && ctx.mode === "tui" ? "Con c le dejás una indicación; Esc pausa." : "Lo que escribas mientras tanto se anota para él.";
		let started = 0;
		const onCommand = (command: string, owner?: string) => {
			const what = owner ? `esperando turno de checks (${owner}) para ${command}` : `${command} (${++started} de ${total})`;
			session.working(ctx, what, `antes de pasarle el turno al Implementador corro el setup y los gates sobre la base: ${what}. ${keys}`);
		};
		session.working(ctx, "preparando implementation");
		const checkout = { root: state.worktree, commonDir: state.commonDir }, deps = { ...session.gates, now: session.now, onCommand };
		const git = { runner: session.runner, signal }, before = await changedFiles(git, state.worktree);
		// Un comando cortado devuelve su corrida en vez de fallar: un stop no es un setup en rojo.
		const setup = await runCommands(checkout, step.settings.setup ?? [], "setup", signal, deps);
		signal.throwIfAborted();
		if (!green(setup)) { await session.pause(ctx, `El setup falló:\n${runLines(setup).join("\n")}\n${setup.at(-1)?.output.slice(-1500) ?? ""}`); return; }
		const baseline = await runCommands(checkout, step.settings.gates ?? [], "gate", signal, deps);
		signal.throwIfAborted();
		const artifacts = (await changedFiles(git, state.worktree)).filter((file) => !before.includes(file)).slice(0, 2000);
		state = await session.save((s) => { s.stage = "working"; s.attempts = 0; s.baseline = baseline; s.artifacts = artifacts; });
		session.working(ctx, undefined);
	}
	const model = await session.enterImplementer(ctx);
	if (signal.aborted) { await session.leaveImplementer(ctx); signal.throwIfAborted(); }
	ctx.ui.notify(`Flujo #${state.issue.number} · implementation · ${model}`, "info");
	// Lo que la persona escribió antes (Comentar, o mientras OMI corría el setup) le llega a este step, también lo que
	// anotó hasta recién: el arranque sale del estado ya marcado.
	const marked = await session.save((s) => { for (const i of s.indications) if (!i.delivered) { i.delivered = true; i.step = "implementation"; } });
	session.pi.sendMessage({ customType: FLOW_MESSAGE, content: implementationKickoff(marked, session.config(marked), resumed), display: true }, { triggerTurn: true });
}

/** `pr`: push del commit con los gates en verde y PR draft con `Closes #N`. Si la rama ya tiene PR, lo reusa. */
async function openPullRequest(session: FlowSession, ctx: ExtensionContext, step: FlowStep, ask: boolean, signal: AbortSignal): Promise<boolean> {
	let state = session.current();
	const commit = state.commit;
	if (!commit) { await session.pause(ctx, "No hay un commit de implementation para publicar"); return false; }
	const told = state.indications.filter((i) => i.step === "implementation").length;
	const mentions = told ? `\nEl cuerpo incluye ${told === 1 ? "tu indicación" : `tus ${told} indicaciones`}.` : "";
	if (ask && !await confirm(session, ctx, "pr", `PR draft · issue #${state.issue.number}\nGates en verde · ${commit.sha.slice(0, 7)} ${terminalSafe(commit.message)}${mentions}\n¿Abro el PR draft?`, ["Seguir", "Pausar"], signal)) return false;
	session.working(ctx, "publicando el PR draft", "publico la rama y abro el PR draft.");
	const git = { runner: session.runner, signal };
	await assertBranch(git, state.worktree, state.branch);
	const head = await headOf(git, state.worktree);
	if (head !== commit.sha) { await session.pause(ctx, `El worktree avanzó a ${head.slice(0, 12)} después de que pasaron los gates sobre ${commit.sha.slice(0, 12)}. Volvé a ese commit y seguí con /omi-flow.`); return false; }
	let pr = await findPullRequest(git, state.worktree, state.repo, state.branch);
	if (pr?.state !== "MERGED" && await remoteHead(git, state.worktree, state.branch) !== head) await pushBranch(git, state.worktree, head, state.branch);
	if (!pr) pr = await createDraftPullRequest(git, state.worktree, state.repo, { branch: state.branch, title: commit.message, body: pullRequestBody(state) });
	const opened = pr;
	state = await session.save((s) => { s.pr = { number: opened.number, url: opened.url }; moveOn(s, session.config(s)); });
	session.working(ctx, undefined);
	ctx.ui.notify(`Flujo #${state.issue.number} · PR draft #${opened.number}: ${opened.url}`, "info");
	return true;
}

/** Lecturas del PR para confirmar el merge después del PUT: GitHub puede tardar en mostrarlo. */
const CONFIRM_READS = 3;

/** `merge`: PR a listo, espera del CI y merge del commit con los gates en verde, con el `method` de settings y sin bypass de
 * admin. Antes de tocar GitHub mira el PR: un merge hecho afuera, o uno que un corte dejó sin guardar, cuenta y no se repite. */
async function mergePullRequest(session: FlowSession, ctx: ExtensionContext, step: FlowStep, ask: boolean, signal: AbortSignal): Promise<boolean> {
	const state = session.current(), { commit, pr } = state;
	if (!commit || !pr) { await session.pause(ctx, "No hay un PR del flujo para mergear"); return false; }
	const gh = { runner: session.runner, signal }, root = state.mainRoot, method = step.settings.method ?? "squash";
	const read = () => readPull(gh, root, state.repo, pr.number, state.branch);
	session.working(ctx, `leyendo el PR #${pr.number}`);
	let pull = await read();
	const settled = await landed(session, ctx, pull, commit.sha);
	if (settled !== undefined) return settled;
	if (state.stage !== "working") {
		const limit = minutes(session.ci.limitMs);
		if (ask && !await confirm(session, ctx, "merge", `Merge · issue #${state.issue.number}\nPR #${pr.number} · ${commit.sha.slice(0, 7)} ${terminalSafe(commit.message)}\n${pull.isDraft ? "Lo paso a listo, espero" : "Espero"} el CI (hasta ${limit} min) y lo mergeo con ${method}.\n¿Mergeo el PR?`, ["Seguir", "Pausar"], signal)) return false;
		// Con el sí guardado, un corte durante la espera no vuelve a preguntar.
		await session.save((s) => { s.stage = "working"; });
	}
	if (pull.isDraft) {
		session.working(ctx, `pasando el PR #${pr.number} a listo`, `paso el PR #${pr.number} a listo para revisar.`);
		// Puede haber llegado igual: se mira antes de decir que falló.
		try { await markReady(gh, root, state.repo, pr.number); }
		catch (error) { signal.throwIfAborted(); if ((await read()).isDraft) throw error; }
	}
	session.working(ctx, `esperando el CI del PR #${pr.number}`, `espero el CI del PR #${pr.number}, hasta ${minutes(session.ci.limitMs)} min.`);
	const ci = await waitForCi(session.ci, {
		signal, read, stop: (p) => p.state !== "OPEN" || p.headSha !== commit.sha,
		// El texto trae su propio tiempo y cambia cada minuto; el reloj del panel sigue el de toda la espera.
		progress: (waiting, elapsed) => session.working(ctx, `CI del PR #${pr.number}: ${waiting} (${elapsed})`, undefined, `esperando el CI del PR #${pr.number}`),
	});
	if (ci.outcome === "stopped") return await landed(session, ctx, ci.pull, commit.sha) ?? false;
	if (ci.outcome === "failed") { await session.pause(ctx, `El CI del PR #${pr.number} está en rojo: ${ci.names.length > 1 ? "fallaron" : "falló"} ${listed(ci.names)}. Si es intermitente, volvé a correrlo en GitHub y seguí con /omi-flow. Un commit nuevo no se mergea desde el flujo: mergearlo en GitHub también cuenta.`); return false; }
	if (ci.outcome === "expired") {
		const what = ci.names.length ? `${ci.names.length > 1 ? "siguen pendientes" : "sigue pendiente"} ${listed(ci.names)}` : "GitHub no informó ningún check";
		await session.pause(ctx, `El CI del PR #${pr.number} no terminó en ${minutes(session.ci.limitMs)} min: ${what}. /omi-flow vuelve a esperarlo.`);
		return false;
	}
	session.working(ctx, `mergeando el PR #${pr.number}`, `${ci.outcome === "none" ? "el PR no tiene checks" : "CI en verde"}: mergeo el PR #${pr.number} con ${method}, en ${commit.sha.slice(0, 7)}.`);
	let refused: string | undefined;
	try { await mergePull(gh, root, state.repo, pr.number, commit.sha, method); }
	catch (error) { signal.throwIfAborted(); refused = message(error); }
	// Se confirma leyendo, nunca repitiendo el PUT: un resultado incierto se mira en el PR.
	for (let attempt = 1; ; attempt++) {
		const seen = await read().catch((error: unknown) => { signal.throwIfAborted(); if (attempt === CONFIRM_READS) throw error; return undefined; });
		if (seen) pull = seen;
		const known = seen && (seen.state === "CLOSED" || seen.headSha !== commit.sha || (seen.state === "MERGED" && seen.mergeCommit) || (seen.state === "OPEN" && refused));
		if (known || attempt === CONFIRM_READS) break;
		await session.ci.sleep(Math.min(session.ci.pollMs, 5000), signal);
	}
	const after = await landed(session, ctx, pull, commit.sha);
	if (after !== undefined) return after;
	await session.pause(ctx, refused
		? `GitHub no mergeó el PR #${pr.number}: ${refused}\nRevisá la protección de la rama, los conflictos o tus permisos y seguí con /omi-flow; mergearlo en GitHub también cuenta.`
		: `GitHub aceptó el merge del PR #${pr.number} pero todavía no lo muestra mergeado. /omi-flow lo vuelve a mirar antes de reintentar.`);
	return false;
}

/** El PR ya no espera a OMI: mergeado (afuera, o antes de un corte), cerrado o en otro HEAD. true: el step terminó; false: el
 * flujo se pausó; undefined: sigue abierto en el commit revisado. */
async function landed(session: FlowSession, ctx: ExtensionContext, pull: PullView, sha: string): Promise<boolean | undefined> {
	if (pull.state === "MERGED") {
		const merged = pull.mergeCommit;
		if (!merged) throw new Error(`GitHub dice que el PR #${pull.number} está mergeado pero no informa el commit del merge; /omi-flow lo vuelve a mirar`);
		const saved = await session.save((s) => { s.merge = { commit: merged, at: pull.mergedAt ?? session.now() }; moveOn(s, session.config(s)); });
		session.working(ctx, undefined);
		ctx.ui.notify(`Flujo #${saved.issue.number} · PR #${pull.number} mergeado · ${merged.slice(0, 12)}`, "info");
		return true;
	}
	if (pull.state === "CLOSED") {
		// Termina sin error: cerrar el PR es una decisión, no un fallo. Los steps que seguían ya no tienen sobre qué correr.
		await session.save((s) => { s.status = "done"; s.stage = "pending"; delete s.owner; if (s.pr) s.pr.closed = true; s.reason = `El PR #${pull.number} se cerró sin merge: ${pull.url}`; });
		session.working(ctx, undefined);
		return true;
	}
	if (pull.headSha !== sha) {
		await session.pause(ctx, `El PR #${pull.number} avanzó a ${pull.headSha.slice(0, 12)}: OMI mergea sólo el commit que pasó los gates (${sha.slice(0, 12)}). Volvé la rama a ese commit y seguí con /omi-flow, o mergealo en GitHub: también cuenta.`);
		return false;
	}
	return undefined;
}
