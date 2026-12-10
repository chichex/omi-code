// Las rondas de `pr` (#143, Fase 3 de OMI Flow): después de abrir o reusar el PR draft, los lentes lo revisan, el verificador (#150)
// junta sus repetidos y revisa su severidad, y el Implementador corrige, hasta `max_rounds`. Cada llamada recibe el issue y las indicaciones
// de la persona ya entregadas (#158): una que contradice al issue manda.
// Una ronda es revisar y corregir; la última revisión sólo anota, así lo que se mergea es lo que se
// revisó. Con `max_rounds: 2`: revisar → corregir → revisar y anotar → `merge`. Si una revisión no deja nada que corregir, `pr` termina.
// El estado es la verdad: cada parte de la ronda (revisar, comentar, corregir, empujar, responder) queda guardada, y `/omi-flow`
// sigue en la que estaba sin repetir lo ya publicado: antes de publicar, OMI busca su marcador en GitHub.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULTS, type FlowStep } from "../../flow/config.ts";
import { numbered, opensRound, PERSON, redact, safePath } from "../../flow/findings.ts";
import { assertBranch, headOf, pushBranch, readCommitDiff, remoteHead } from "../../flow/git.ts";
import { editBody, issueComments, lineComments, postComment, replyInThread, resolveThread, unreachable, viewer, type RemoteComment } from "../../flow/github-comments.ts";
import { readPull } from "../../flow/github.ts";
import { classifierSystem, classifierUser, LENS_MAX_PARTS, lensParts, lensSystem, lensUser, readableByVerifier, verifierDiff, verifierSystem, verifierUser } from "../../flow/lenses.ts";
import { classesOf, commentUrl, markHandled, peopleComments, rememberClasses, sortByClass, type CommentClass, type Person } from "../../flow/people.ts";
import { pullRequestBody } from "../../flow/pr-body.ts";
import { hasMarker, REPLY_MARKER, replyBody, ROUND_MARKER, roundComment } from "../../flow/review-comment.ts";
import type { Discarded, Finding, FlowState, Round, Unasked } from "../../flow/state.ts";
import { moveOn } from "../../flow/steps.ts";
import { applyVerdict, MAX_VERIFIED, VERIFIER } from "../../flow/verifier.ts";
import { shorten } from "../../flow/words.ts";
import type { ModelProfile } from "../../profiles/catalog.ts";
import { resolveSessionProfile, sessionProfileName } from "../../profiles/session.ts";
import { canAsk } from "../questions/ask.ts";
import { ASK_TOOL } from "../questions/tool.ts";
import { ask } from "./ask.ts";
import { callLens, callVerifier, lensModel, type LensModel, type VerifierResult } from "./lens-call.ts";
import { readKit, type ToolKit } from "./lens-tools.ts";
import { correctionKickoff, FLOW_MESSAGE, IMPLEMENTER_TOOLS } from "./prompts.ts";
import type { FlowSession } from "./session.ts";

interface Run { session: FlowSession; ctx: ExtensionContext; signal: AbortSignal; step: FlowStep; max: number; lenses: string[] }
const roundsOf = (state: FlowState): Round[] => state.rounds ?? [];
function roundOf(state: FlowState, number: number): Round {
	const round = state.rounds?.find((item) => item.number === number);
	if (!round) throw new Error(`La ronda ${number} no está en el estado del flujo`);
	return round;
}
const gitOf = (run: Run) => ({ runner: run.session.runner, signal: run.signal });
/** Un comentario de OMI ya publicado: su marcador en la primera línea y escrito por quien usa `gh`. El marcador es HTML oculto y
 * cualquiera puede escribirlo: el de otro autor no cuenta, así no le impide a OMI publicar una ronda o una respuesta. Sin login
 * (GitHub no lo dijo), vale el marcador solo. */
const published = (comments: readonly RemoteComment[], marker: string, me: string | undefined) =>
	comments.some((comment) => hasMarker(comment.body, marker) && (me === undefined || comment.author === me));
const finish = (run: Run) => run.session.save((s) => moveOn(s, run.session.config(s)));
/** Los lentes de OMI de `pr`; los propios (`path`) llegan en la Fase 6. */
export const omiLenses = (step: FlowStep): string[] => step.lenses.filter((lens) => lens.kind === "omi").map((lens) => lens.id);
const maxRounds = (step: FlowStep) => step.settings.max_rounds ?? DEFAULTS.max_rounds;
/** Lecturas del PR antes de decir que su HEAD no es el revisado: justo después de un push, GitHub puede mostrar todavía el anterior. */
const HEAD_READS = 3;
/** Cuántas llamadas de lentes corren a la vez: un diff por partes y varios lentes no tiran de golpe decenas de pedidos al proveedor. */
const LENS_CALLS_AT_ONCE = 4;
/** Como Promise.all sobre `items`, pero con a lo sumo `limit` en vuelo; los resultados salen en el orden de `items`. */
async function pooled<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) { const at = next++; results[at] = await work(items[at]!); }
	}));
	return results;
}

/** `pr` después de abrir el PR: las rondas. Sin lentes de OMI, el step termina enseguida. true: el step terminó y el flujo sigue;
 * false: quedó pausado o el turno pasó al Implementador. `requested`: el /omi-flow que retomó es el sí a la primera pregunta. */
export async function reviewRounds(session: FlowSession, ctx: ExtensionContext, step: FlowStep, signal: AbortSignal, requested: boolean): Promise<boolean> {
	const lenses = omiLenses(step);
	if (!lenses.length) { await session.save((s) => moveOn(s, session.config(s))); return true; }
	const run: Run = { session, ctx, signal, step, max: maxRounds(step), lenses };
	let yes = requested, fresh = false;
	for (;;) {
		signal.throwIfAborted();
		const round = roundsOf(session.current()).at(-1);
		if (!round || round.stage === "done") {
			const began = await begin(run, yes);
			yes = false;
			if (began === "go") continue;
			return began === "end";
		}
		switch (round.stage) {
			case "review": if (!await review(run, round)) return false; break;
			case "found": {
				const next = await decide(run, round, yes);
				yes = false;
				if (next === "stop") return false;
				fresh = next === "fix";
				break;
			}
			case "fixing": await correct(run, round, !fresh); return false;
			case "fixed": if (!await push(run, round)) return false; break;
			case "pushed": await answer(run, round); if (await close(run, round)) return true; break;
		}
	}
}

/** Arranca la ronda siguiente: mira el PR, pregunta si `auto_review` es false y deja la ronda en `review`. */
async function begin(run: Run, yes: boolean): Promise<"go" | "end" | "stop"> {
	const { session, ctx, signal } = run, state = session.current(), { commit, pr } = state;
	if (!commit || !pr) { await session.pause(ctx, "No hay un PR del flujo para revisar"); return "stop"; }
	const number = roundsOf(state).length + 1, git = gitOf(run);
	if (number > run.max) { await finish(run); return "end"; }
	await assertBranch(git, state.worktree, state.branch);
	const head = await headOf(git, state.worktree);
	if (head !== commit.sha) { await session.pause(ctx, `El worktree avanzó a ${head.slice(0, 12)} después de que pasaron los gates sobre ${commit.sha.slice(0, 12)}. Volvé a ese commit y seguí con /omi-flow.`); return "stop"; }
	session.working(ctx, `leyendo el PR #${pr.number}`);
	let pull = await readPull(git, state.mainRoot, state.repo, pr.number, state.branch);
	for (let read = 1; read < HEAD_READS && pull.state === "OPEN" && pull.headSha !== commit.sha; read++) {
		await session.ci.sleep(Math.min(session.ci.pollMs, 5000), signal);
		pull = await readPull(git, state.mainRoot, state.repo, pr.number, state.branch);
	}
	session.working(ctx, undefined);
	// Mergeado o cerrado afuera: lo ve `merge`, que sabe terminar el flujo.
	if (pull.state !== "OPEN") { await finish(run); return "end"; }
	if (pull.headSha !== commit.sha) {
		// Atrás, no adelante: GitHub todavía no muestra el push de la corrección.
		const behind = roundsOf(state).some((item) => item.commit === pull.headSha);
		await session.pause(ctx, behind
			? `GitHub todavía muestra el PR #${pr.number} en ${pull.headSha.slice(0, 12)}, de antes de la corrección ${commit.sha.slice(0, 12)}. /omi-flow lo vuelve a mirar.`
			: `El PR #${pr.number} avanzó a ${pull.headSha.slice(0, 12)}: OMI revisa sólo el commit que pasó los gates (${commit.sha.slice(0, 12)}). Volvé la rama a ese commit y seguí con /omi-flow.`);
		return "stop";
	}
	if (!run.step.settings.auto_review && !yes) {
		const answered = await ask(session, ctx, "pr", `Revisión · issue #${state.issue.number} · ronda ${number} de ${run.max}\nPR #${pr.number} · ${commit.sha.slice(0, 7)}\nLentes: ${run.lenses.join(", ")}\n¿Reviso el PR?`, { optional: true }, signal);
		if (answered === "stop") return "stop";
		if (answered === "skip") {
			await session.save((s) => { (s.rounds ??= []).push({ number, commit: commit.sha, stage: "done", findings: [], missing: [], skipped: true }); moveOn(s, session.config(s)); });
			ctx.ui.notify(`Flujo #${state.issue.number} · ronda ${number} salteada: sigue a merge sin revisar.`, "info");
			return "end";
		}
	}
	await session.save((s) => { (s.rounds ??= []).push({ number, commit: commit.sha, stage: "review", findings: [], missing: [] }); });
	return "go";
}

const asFinding = (person: Person, id: string): Finding => {
	const path = person.path ? safePath(person.path) : undefined;
	return { id, source: PERSON, severity: "unknown", text: redact(person.text).slice(0, 4000), ...(path ? { path, ...(person.line ? { line: person.line } : {}) } : {}),
		comment: { key: person.key, kind: person.kind, id: person.id, author: person.author.slice(0, 100), ...(person.thread ? { thread: person.thread } : {}) } };
};

/** Cuántos comentarios de personas entran en una llamada de clasificación y, como mucho, en una ronda: el estado tiene un tope de hallazgos. */
const LOT = 50;
/** El tope de hallazgos por ronda del estado (`findings` del schema de la ronda). */
const ROUND_MAX_FINDINGS = 500;
/** Cuántos comentarios que no piden nada guarda una ronda, como mucho. */
const UNASKED_MAX = 200;

/** Resuelve el modelo de la fila `pr · verificador` y corre `call`. Cualquier fallo (un modelo que no está o no tiene autenticación, el
 * proveedor, el plazo, una respuesta cortada o sin ningún ítem que corresponda a lo que recibió) vuelve como `reason`; sólo un corte del
 * flujo tira. */
async function withVerifier(run: Run, profile: ModelProfile | null, status: { label: string; detail: string }, call: (model: LensModel) => Promise<VerifierResult>): Promise<VerifierResult> {
	const { session, ctx, signal } = run;
	try {
		const model = lensModel(ctx, profile, VERIFIER);
		session.working(ctx, status.label, status.detail);
		return await call(model);
	} catch (error) {
		signal.throwIfAborted();
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** Qué se sabe de los comentarios antes de preguntarle al verificador: la clase que ya se guardó de cada uno (`cached`, no se vuelve a
 * clasificar) y los que hay que mandarle (`send`). Uno que el verificador no ve entero no se le manda: entra sin clasificar. */
function toClassify(state: FlowState, people: readonly Person[]): { cached: Map<string, CommentClass>; send: Person[] } {
	const known = new Map((state.classified ?? []).map((item) => [item.key, item.class] as const)), cached = new Map<string, CommentClass>(), send: Person[] = [];
	for (const person of people) {
		const kind = known.get(person.key);
		if (kind) cached.set(person.key, kind);
		else if (readableByVerifier(person)) send.push(person);
	}
	return { cached, send };
}
/** Avisa de los comentarios que el verificador contestó sin clasificar: entran en la ronda como un pedido. */
function noteUnclassified(run: Run, sent: readonly Person[], classes: ReadonlyMap<string, CommentClass>): void {
	const left = sent.filter((person) => !classes.has(person.key)).length;
	if (left) run.ctx.ui.notify(`Flujo #${run.session.current().issue.number} · el verificador no clasificó ${left === 1 ? "un comentario" : `${left} de ${sent.length} comentarios`}: ${left === 1 ? "entra" : "entran"} sin clasificar.`, "warning");
}

/** Los comentarios que no piden nada, como los guarda la ronda: autor, link, un extracto con los secretos tapados y la clase. */
function unaskedOf(state: FlowState, quiet: readonly Person[], classes: ReadonlyMap<string, CommentClass>): Unasked[] {
	return quiet.flatMap((person) => {
		const kind = classes.get(person.key);
		return kind ? [{ key: person.key, author: person.author.slice(0, 100), class: kind, excerpt: shorten(redact(person.text), 300), url: commentUrl(state.repo, { pr: state.pr?.number ?? 0, issue: state.issue.number }, person) }] : [];
	});
}

/** Clasifica comentarios de personas cuando no hay hallazgos de los lentes que verificar (#151): una llamada propia al verificador, con
 * su propio prompt, sin tools y sin el pedido ni el diff. Lo ya clasificado (`state.classified`) no se vuelve a preguntar. Lo que no
 * clasifica (un fallo, una respuesta sin ese comentario o con una clase que no vale) entra: ante la duda, entra, y se avisa. `failed`: por qué
 * no hubo resultado. Nunca frena el flujo; sólo un corte tira. */
async function classifyComments(run: Run, people: readonly Person[]): Promise<{ classes: ReadonlyMap<string, CommentClass>; failed?: string }> {
	const { session, ctx, signal } = run, state = session.current(), { cached, send } = toClassify(state, people);
	if (!send.length) return { classes: cached };
	try {
		const { profile } = resolveSessionProfile(await session.profiles.readCatalog(), sessionProfileName(ctx));
		const many = send.length === 1 ? "el comentario" : `los ${send.length} comentarios`;
		const result = await withVerifier(run, profile, { label: `clasificando ${many} de personas`, detail: `clasifico ${many} de personas del PR #${state.pr?.number ?? "?"}.` },
			(model) => callVerifier(ctx, { model, system: classifierSystem(), user: classifierUser(send), known: new Set() }, signal, session.lens));
		if (!result.ok) return failedClassifying(run, cached, send, result.reason);
		const classes = new Map([...cached, ...classesOf(send, result.classes ?? [])]);
		noteUnclassified(run, send, classes);
		return { classes };
	} catch (error) {
		signal.throwIfAborted();
		return failedClassifying(run, cached, send, error instanceof Error ? error.message : String(error));
	} finally { session.working(ctx, undefined); }
}
function failedClassifying(run: Run, cached: Map<string, CommentClass>, send: readonly Person[], reason: string): { classes: ReadonlyMap<string, CommentClass>; failed: string } {
	run.ctx.ui.notify(`Flujo #${run.session.current().issue.number} · el verificador no dio resultado: ${reason}. ${send.length === 1 ? "El comentario entra" : "Los comentarios entran"} sin clasificar.`, "warning");
	return { classes: cached, failed: reason };
}

/** Lo que deja el verificador en una ronda: los hallazgos de los lentes ya depurados, lo que descartó y la clase que le dio a cada
 * comentario de una persona (por su `key`; sin clase, el comentario entra). */
interface Verified { findings: Finding[]; discarded: Discarded[]; classes: ReadonlyMap<string, CommentClass>; unverified?: string }

/** El verificador junta los repetidos de los lentes, revisa la severidad de cada uno y descarta lo que el material contradice (#150), y en
 * la misma llamada clasifica los comentarios de personas que van a entrar en la ronda (#151). Sin hallazgos de los lentes, los comentarios
 * van en una llamada que sólo los clasifica; sin ninguno de los dos no hay nada que verificar. Cualquier fallo del verificador deja la ronda
 * con los hallazgos como los dieron los lentes y los comentarios sin clasificar (entran todos), y lo dice: nunca la frena. Sólo un corte del
 * flujo tira. */
async function verify(run: Run, round: Round, found: Finding[], people: readonly Person[], parts: readonly string[], profile: ModelProfile | null, tools: ToolKit): Promise<Verified> {
	const { session, ctx, signal } = run, state = session.current();
	if (!found.length) {
		const done = await classifyComments(run, people);
		return { findings: found, discarded: [], classes: done.classes, ...(done.failed ? { unverified: done.failed.slice(0, 500) } : {}) };
	}
	const { cached, send } = toClassify(state, people), same: Verified = { findings: found, discarded: [], classes: cached };
	const items = `${found.length === 1 ? "el hallazgo" : `los ${found.length} hallazgos`} de los lentes${send.length ? ` y ${send.length === 1 ? "el comentario" : `los ${send.length} comentarios`} de personas` : ""}`;
	const { diff, shown } = verifierDiff(parts);
	const result = await withVerifier(run, profile, { label: `verificando ${items}`, detail: `verifico ${items} del PR #${state.pr?.number ?? "?"} (ronda ${round.number} de ${run.max}).` },
		(model) => callVerifier(ctx, { model, system: verifierSystem(), user: verifierUser({ issue: state.issue, indications: state.indications, base: state.base.commit, commit: round.commit, findings: found, comments: send, diff, shown, total: parts.length }), tools, known: new Set(found.map((finding) => finding.id)) }, signal, session.lens));
	if (!result.ok) {
		ctx.ui.notify(`Flujo #${state.issue.number} · el verificador no dio resultado: ${result.reason}. La ronda sigue con los hallazgos sin verificar${send.length ? " y los comentarios sin clasificar: entran todos" : ""}.`, "warning");
		return { ...same, unverified: result.reason.slice(0, 500) };
	}
	const verdict = applyVerdict(found, result), classes = new Map([...cached, ...classesOf(send, result.classes ?? [])]);
	noteUnclassified(run, send, classes);
	return { findings: numbered(verdict.findings), discarded: verdict.discarded, classes };
}

/** Cada lente revisa el diff del commit, el verificador depura sus hallazgos y las personas con escritura aportan sus comentarios:
 * todo queda en la ronda. El verificador clasifica los comentarios en la misma llamada (#151): el que informa o aprueba no es un
 * hallazgo, queda en `handled` y la ronda lo cuenta. false: ningún lente dio resultado y el flujo quedó pausado. */
async function review(run: Run, round: Round): Promise<boolean> {
	const { session, ctx, signal } = run, state = session.current(), pr = state.pr!, git = gitOf(run);
	session.working(ctx, `revisando el PR con ${run.lenses.length} ${run.lenses.length === 1 ? "lente" : "lentes"}`, `reviso el PR #${pr.number} (ronda ${round.number} de ${run.max}) con ${run.lenses.join(", ")}.`);
	// Cada parte es una llamada por lente: un diff enorme no se revisa entero, y la ronda dice cuánto quedó afuera.
	const all = lensParts(await readCommitDiff(git, state.worktree, state.base.commit, round.commit)), parts = all.slice(0, LENS_MAX_PARTS), unread = all.length - parts.length;
	// El modelo de un lente que no está frena la revisión antes de gastar una sola llamada; el del verificador, no: lo resuelve `verify`.
	const { profile } = resolveSessionProfile(await session.profiles.readCatalog(), sessionProfileName(ctx));
	const models = run.lenses.map((lens) => ({ lens, model: lensModel(ctx, profile, lens) }));
	// Los lentes y el verificador leen el repo en el commit revisado, con un tope de llamadas por lente y por parte.
	const tools = readKit({ runner: session.runner, worktree: state.worktree, commit: round.commit });
	const people = await peopleComments(git, state.mainRoot, state.repo, { pr: pr.number, ...(round.number === 1 ? { issue: { number: state.issue.number, since: state.createdAt } } : {}), handled: state.handled ?? [] });
	const calls = models.flatMap(({ lens, model }) => parts.map((part, index) => ({ lens, model, part, index })));
	const results = await pooled(calls, LENS_CALLS_AT_ONCE, async ({ lens, model, part, index }) => ({
		lens, index, result: await callLens(ctx, { lens, model, system: lensSystem(lens), user: lensUser({ issue: state.issue, indications: state.indications, base: state.base.commit, commit: round.commit, part, index, total: all.length }), tools }, signal, session.lens),
	}));
	// Sin un solo resultado no hubo revisión: seguir a merge sería mergear algo que ningún lente leyó.
	if (!results.some(({ result }) => result.ok)) {
		session.working(ctx, undefined);
		const why = [...new Set(results.flatMap(({ result }) => result.ok ? [] : [result.reason]))].slice(0, 3).join("; ");
		await session.pause(ctx, `Ningún lente pudo revisar el PR #${pr.number} en la ronda ${round.number}: ${why}. Sin revisión no sigue a merge; /omi-flow la reintenta.`);
		return false;
	}
	// El estado tiene un tope de tamaño: una ronda guarda los más graves de los lentes (lo que pasa del tope, la ronda lo dice) y los primeros comentarios.
	const ranked = numbered(results.flatMap(({ result }) => result.ok ? result.findings : [])), sent = ranked.slice(0, MAX_VERIFIED), left = ranked.length - sent.length;
	const missing = [
		...(left ? [{ lens: "todos", reason: `${left} ${left === 1 ? "hallazgo" : "hallazgos"} de los lentes, los menos graves, ${left === 1 ? "queda afuera" : "quedan afuera"} de la ronda: pasa el tope de ${MAX_VERIFIED}` }] : []),
		...(unread ? [{ lens: "todos", reason: `${unread} de ${all.length} partes del diff sin revisar: pasa el tope de ${LENS_MAX_PARTS} partes por lente` }] : []),
		...results.flatMap(({ lens, index, result }) => result.ok ? [] : [{ lens, reason: `${all.length > 1 ? `parte ${index + 1} de ${all.length}: ` : ""}${result.reason}`.slice(0, 500) }]),
	];
	if (unread) ctx.ui.notify(`Flujo #${state.issue.number} · el diff del PR tiene ${all.length} partes y cada lente revisa hasta ${LENS_MAX_PARTS}: ${unread} quedan sin revisar, y la ronda lo dice.`, "warning");
	const asked = people.slice(0, LOT), checked = await verify(run, round, sent, asked, all, profile, tools), lensFindings = checked.findings;
	const { enter, quiet } = sortByClass(asked, checked.classes);
	await session.save((s) => {
		const open = roundOf(s, round.number), unasked = unaskedOf(s, quiet, checked.classes);
		open.findings = [...lensFindings, ...enter.map((person, index) => asFinding(person, `h${lensFindings.length + index + 1}`))]; open.missing = missing.slice(0, 50); open.stage = "found";
		if (unasked.length) open.unasked = unasked.slice(0, UNASKED_MAX);
		if (checked.discarded.length) open.discarded = checked.discarded;
		if (checked.unverified) open.unverified = checked.unverified;
		markHandled(s, asked);
	});
	session.working(ctx, undefined);
	return true;
}

/** Publica el comentario de la ronda (si GitHub no lo tiene ya, por su marcador) y decide: corregir o sólo anotar. Con `auto_fix`
 * en false pregunta antes de corregir. */
async function decide(run: Run, round: Round, yes: boolean): Promise<"fix" | "noted" | "stop"> {
	const { session, ctx, signal } = run, state = session.current(), pr = state.pr!, git = gitOf(run);
	if (!round.commented) {
		session.working(ctx, `publicando la ronda ${round.number} en el PR #${pr.number}`);
		const marker = ROUND_MARKER(round.number), me = await viewer(git, state.mainRoot);
		if (!published(await issueComments(git, state.mainRoot, state.repo, pr.number), marker, me)) await postComment(git, state.mainRoot, state.repo, { kind: "pr", number: pr.number }, roundComment(round, run.max));
		await session.save((s) => { roundOf(s, round.number).commented = true; });
		session.working(ctx, undefined);
	}
	const opening = round.findings.filter(opensRound), last = round.number >= run.max;
	if (last || !opening.length) {
		const why = last ? "es la última revisión del PR y sólo anota: lo que se mergea es lo que se revisó" : "no abre ronda";
		await session.save((s) => { const open = roundOf(s, round.number); for (const finding of open.findings) if (finding.comment && !finding.outcome) finding.outcome = { fixed: false, note: why }; open.stage = "pushed"; });
		return "noted";
	}
	if (!run.step.settings.auto_fix && !yes) {
		const told = state.indications.filter((item) => !item.delivered).length;
		const answered = await ask(session, ctx, "pr", `Corrección · issue #${state.issue.number} · ronda ${round.number} de ${run.max}\n${opening.length} ${opening.length === 1 ? "hallazgo abre" : "hallazgos abren"} ronda${told ? ` · ${told === 1 ? "tu indicación le llega" : `tus ${told} indicaciones le llegan`} al Implementador` : ""}\n¿Lo corrijo?`, { note: true }, signal);
		if (answered !== "yes") return "stop";
	}
	await session.save((s) => { roundOf(s, round.number).stage = "fixing"; s.attempts = 0; });
	return "fix";
}

/** El turno pasa al Implementador, con los hallazgos como datos. Al cerrar con omi_flow_done, la extensión vuelve a llamar a `drive`. */
async function correct(run: Run, round: Round, resumed: boolean): Promise<void> {
	const { session, ctx, signal } = run, state = session.current(), asks = canAsk(ctx);
	// Bajo el umbral de confianza el Implementador le pregunta a la persona con omi_ask, si hay pantalla.
	const model = await session.enterImplementer(ctx, asks ? [...IMPLEMENTER_TOOLS, ASK_TOOL] : IMPLEMENTER_TOOLS);
	if (signal.aborted) { await session.leaveImplementer(ctx); signal.throwIfAborted(); }
	ctx.ui.notify(`Flujo #${state.issue.number} · pr · corrección de la ronda ${round.number} · ${model}`, "info");
	const marked = await session.save((s) => { for (const item of s.indications) if (!item.delivered) { item.delivered = true; item.step = "pr"; item.round = round.number; } });
	// Las de esta corrección, también al retomarla: el arranque nuevo no depende de que el chat conserve el anterior.
	const told = marked.indications.filter((item) => item.step === "pr" && item.round === round.number).map((item) => item.text);
	session.pi.sendMessage({ customType: FLOW_MESSAGE, content: correctionKickoff(marked, roundOf(marked, round.number), session.config(marked), resumed, told, asks), display: true }, { triggerTurn: true });
}

/** Empuja el commit de la corrección al mismo PR, sin force. Desde acá es el commit revisado: `merge` mergea ese. */
async function push(run: Run, round: Round): Promise<boolean> {
	const { session, ctx } = run, state = session.current(), fix = round.fix, git = gitOf(run);
	if (!fix) throw new Error(`La ronda ${round.number} no tiene un commit de corrección`);
	session.working(ctx, "empujando la corrección", `empujo ${fix.sha.slice(0, 7)} al PR #${state.pr!.number}.`);
	await assertBranch(git, state.worktree, state.branch);
	const head = await headOf(git, state.worktree);
	if (head !== fix.sha) { await session.pause(ctx, `El worktree avanzó a ${head.slice(0, 12)} después de la corrección ${fix.sha.slice(0, 12)}. Volvé a ese commit y seguí con /omi-flow.`); return false; }
	if (await remoteHead(git, state.worktree, state.branch) !== head) await pushBranch(git, state.worktree, head, state.branch);
	await session.save((s) => { if (s.commit) s.commit.sha = fix.sha; roundOf(s, round.number).stage = "pushed"; });
	session.working(ctx, undefined);
	return true;
}

/** Actualiza el cuerpo del PR con las rondas y responde cada comentario de una persona con lo que se hizo. Si está en una línea del
 * diff y se corrigió, además cierra su hilo: uno que no se cambia queda abierto, así se ve. Un comentario general no se puede
 * cerrar: va una respuesta en el PR (o en el issue). */
async function answer(run: Run, round: Round): Promise<void> {
	const { session, ctx } = run, state = session.current(), pr = state.pr!.number, git = gitOf(run), { mainRoot: root, repo } = state;
	const lists = new Map<string, Promise<RemoteComment[]>>(), me = await viewer(git, root);
	const listed = (key: string, load: () => Promise<RemoteComment[]>) => { if (!lists.has(key)) lists.set(key, load()); return lists.get(key)!; };
	const mark = (id: string, flag: "replied" | "resolved") => session.save((s) => { const finding = roundOf(s, round.number).findings.find((item) => item.id === id); if (finding) finding[flag] = true; });
	session.working(ctx, "publicando lo que se hizo en el PR", `actualizo el cuerpo del PR #${pr} y respondo los comentarios.`);
	await editBody(git, root, repo, pr, pullRequestBody(state));
	for (const finding of roundOf(session.current(), round.number).findings) {
		const comment = finding.comment;
		if (!comment) continue;
		const thread = comment.thread ?? comment.id, marker = REPLY_MARKER(comment.key);
		if (!finding.replied) {
			const body = replyBody(finding, roundOf(session.current(), round.number).fix?.sha), target = comment.kind === "issue" ? state.issue.number : pr;
			const already = published(await (comment.kind === "line" ? listed("line", () => lineComments(git, root, repo, pr)) : listed(`issue:${target}`, () => issueComments(git, root, repo, target))), marker, me);
			try {
				if (!already && comment.kind === "line") await replyInThread(git, root, repo, pr, thread, body);
				else if (!already) await postComment(git, root, repo, { kind: comment.kind === "issue" ? "issue" : "pr", number: target }, body);
			} catch (error) {
				// Un comentario borrado o una conversación bloqueada: no hay a quién responder, y reintentar trabaría el flujo acá.
				if (!unreachable(error)) throw error;
				ctx.ui.notify(`Flujo #${state.issue.number} · no pude responder el comentario de @${comment.author} (${comment.key}): ${error instanceof Error ? error.message : "error"}. Sigo sin esa respuesta.`, "warning");
			}
			await mark(finding.id, "replied");
		}
		if (comment.kind === "line" && finding.outcome?.fixed && !finding.resolved) { await resolveThread(git, root, repo, pr, thread); await mark(finding.id, "resolved"); }
	}
	session.working(ctx, undefined);
}

/** La ronda terminó. Sin corrección no hay otro commit que revisar y `pr` termina; con una, sigue la ronda siguiente. */
async function close(run: Run, round: Round): Promise<boolean> {
	const ends = !round.fix;
	await run.session.save((s) => { roundOf(s, round.number).stage = "done"; if (ends) moveOn(s, run.session.config(s)); });
	return ends;
}

/** Cuántas veces vuelve a leer los comentarios `lateComments` antes de dejar seguir a `merge`: uno que llega mientras se clasifica se trata igual. */
const LATE_READS = 10;

/** Actualiza el cuerpo del PR con lo que hay en el estado. Un fallo de GitHub se avisa y no frena: es información, no el merge. */
async function refreshBody(run: Run): Promise<void> {
	const { session, ctx, signal } = run, state = session.current(), pr = state.pr!.number;
	try { await editBody(gitOf(run), state.mainRoot, state.repo, pr, pullRequestBody(state)); }
	catch (error) { signal.throwIfAborted(); ctx.ui.notify(`Flujo #${state.issue.number} · no pude actualizar el cuerpo del PR #${pr}: ${error instanceof Error ? error.message : "error"}. Sigo sin eso.`, "warning"); }
}

/** `merge` mira, antes del PUT, los comentarios de personas con escritura que ninguna ronda trató: los que llegaron después de la
 * última, o los que no entraron en ella. Los clasifica el verificador (#151), en lotes de `LOT`, hasta agotar los pendientes: uno que no
 * pide nada («Corregido en abc1234») ni abre otra ronda ni se responde; queda en `handled` y en la ronda, y se avisa. Después vuelve a
 * leer, y si llegó uno mientras clasificaba lo trata igual. Si de los demás quedan rondas, el flujo vuelve a `pr` para otra (true) y guarda
 * la clase de cada uno: la ronda no los clasifica de nuevo. Si no, `merge` sigue: los comentarios se anotan y se responden. */
export async function lateComments(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<boolean> {
	const first = session.current(), step = session.config(first).steps.find((item) => item.id === "pr"), last = roundsOf(first).at(-1), pr = first.pr;
	if (!step || !pr || !last || last.skipped || !omiLenses(step).length) return false;
	const max = maxRounds(step), run: Run = { session, ctx, signal, step, max, lenses: omiLenses(step) }, another = roundsOf(first).length < max;
	const entering: Person[] = [], seen = new Set<string>();
	let silent = 0;
	reading: for (let read = 0; read < LATE_READS; read++) {
		const state = session.current();
		const pending = await peopleComments({ runner: session.runner, signal }, state.mainRoot, state.repo, { pr: pr.number, handled: [...state.handled ?? [], ...seen] });
		if (!pending.length) break;
		for (let at = 0; at < pending.length; at += LOT) {
			const lot = pending.slice(at, at + LOT), { classes } = await classifyComments(run, lot), { enter, quiet } = sortByClass(lot, classes);
			await session.save((s) => {
				// Los que entran guardan su clase: la ronda siguiente no los clasifica de nuevo. Los que no piden nada quedan anotados en la ronda.
				rememberClasses(s, new Map(enter.flatMap((person) => classes.has(person.key) ? [[person.key, classes.get(person.key)!] as const] : [])));
				if (!quiet.length) return;
				markHandled(s, quiet);
				const open = roundOf(s, last.number);
				open.unasked = [...open.unasked ?? [], ...unaskedOf(s, quiet, classes)].slice(-UNASKED_MAX);
			});
			silent += quiet.length; entering.push(...enter);
			for (const person of lot) seen.add(person.key);
			// Con otra ronda por delante, uno que entra alcanza para volver a `pr`: ella clasifica el resto.
			if (another && entering.length) break reading;
		}
	}
	const number = session.current().issue.number;
	if (silent) ctx.ui.notify(`Flujo #${number} · ${silent === 1 ? "hay un comentario que no pide nada" : `hay ${silent} comentarios que no piden nada`}: no ${silent === 1 ? "entra" : "entran"} en ninguna ronda y nadie ${silent === 1 ? "lo" : "los"} responde.`, "info");
	if (!entering.length) {
		// Lo que no pide nada ya está en el estado: el cuerpo del PR lo muestra.
		if (silent) await refreshBody(run);
		return false;
	}
	const many = entering.length === 1 ? "un comentario" : `${entering.length} comentarios`;
	if (another) {
		// El sí de merge era para el commit de antes, y la ronda nueva puede cambiarlo: merge vuelve a preguntar.
		await session.save((s) => { s.step = "pr"; s.stage = "pending"; delete s.approved; });
		ctx.ui.notify(`Flujo #${number} · hay ${many} que ninguna ronda trató: vuelve a pr para otra.`, "info");
		return true;
	}
	// Sin otra ronda, se anotan en la última y se responden. El estado tiene un tope de hallazgos por ronda: lo que no entra lo ve la próxima mirada.
	const why = `no entró en ninguna ronda y no quedan rondas (max_rounds: ${max}): lo que se mergea es lo que se revisó`;
	const room = Math.max(0, ROUND_MAX_FINDINGS - roundOf(session.current(), last.number).findings.length), taken = entering.slice(0, room), left = entering.length - taken.length;
	if (taken.length) {
		await session.save((s) => {
			const open = roundOf(s, last.number), from = open.findings.length;
			open.findings.push(...taken.map((person, index) => ({ ...asFinding(person, `h${from + index + 1}`), outcome: { fixed: false, note: why } })));
			markHandled(s, taken);
		});
		await answer(run, last);
	}
	ctx.ui.notify(`Flujo #${number} · hay ${many} que ninguna ronda trató y no quedan rondas: queda anotado en el PR y merge sigue.${left ? ` ${left} no entran en el estado de la ronda y quedan sin anotar.` : ""}`, "warning");
	return false;
}
