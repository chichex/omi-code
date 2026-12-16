// El step `plan` de OMI Flow (#133, Fase 5). Con el triage en «con plan» (o sin triage), un Planificador escribe un plan antes de implementar: una llamada aislada (lens-call.ts)
// con el modelo de la fila Planificador, que lee el repo en la base fijada con read, grep y ls, no edita archivos ni corre comandos y no le pregunta nada a nadie (lo abierto ya lo
// preguntó `disambiguation`; lo que decide solo va en «Decisiones»). El estado guarda el plan (la verdad) y OMI lo publica: la sección de OMI del issue queda con «Plan vN» y el
// issue recibe el comentario «Plan vN · M pasos» (o, si el plan no entra en el cuerpo, la sección enlaza a ese comentario). Después los lentes de `plan` lo revisan en rondas,
// como los de `pr` (review.ts): cada ronda deja su comentario en el issue, cuentan los comentarios de personas con escritura (people.ts) y un hallazgo que abre ronda lo corrige el
// Planificador, que devuelve el plan nuevo con qué cambió y por qué: OMI lo publica como «Plan vN+1 · …». La última revisión sólo anota. Cada parte queda guardada: retomar no
// vuelve a escribir un plan ni a publicar lo ya publicado (antes de publicar, OMI busca su marcador en el issue).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FlowStep } from "../../flow/config.ts";
import { intakeMaterial } from "../../flow/disambiguation.ts";
import { lensesOf, numbered, opensRound, redact } from "../../flow/findings.ts";
import { applyHandled, handledProblems } from "../../flow/handled.ts";
import { bodyTooLong } from "../../flow/github.ts";
import { issueComments, postComment, postedId, unreachable, viewer } from "../../flow/github-comments.ts";
import { sectionBlock } from "../../flow/issue-section.ts";
import { planLensSystem, planLensUser, planVerifierSystem, planVerifierUser } from "../../flow/lenses.ts";
import { markHandled, peopleComments, sortByClass } from "../../flow/people.ts";
import { currentPlan, parsePlanReply, planComment, planPlain, plannerFixUser, plannerSystem, plannerUser, planTitle, samePlan, type PlanReply } from "../../flow/plan.ts";
import { localIso, PLAN_MARKER, PLAN_ROUND_MARKER, planReplyBody, planRoundComment, REPLY_MARKER } from "../../flow/review-comment.ts";
import type { FlowState, PlanRound, PlanVersion } from "../../flow/state.ts";
import { moveOn } from "../../flow/steps.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { MAX_VERIFIED } from "../../flow/verifier.ts";
import { shorten } from "../../flow/words.ts";
import { PLANNER_ROW } from "../../profiles/catalog.ts";
import { resolveSessionProfile, sessionProfileName } from "../../profiles/session.ts";
import { ask } from "./ask.ts";
import { modelCall, writeSection } from "./intake.ts";
import { callLens, lensModel } from "./lens-call.ts";
import { readKit } from "./lens-tools.ts";
import { asFinding, classifyComments, gitOf, hasLenses, issueScope, LENS_CALLS_AT_ONCE, LOT, maxRounds, omiLenses, ownComment, pooled, published, unaskedOf, verifyPost, verifyRound, type Run } from "./review.ts";
import type { FlowSession } from "./session.ts";

const versionOf = (state: FlowState, number: number): PlanVersion => {
	const version = state.plan?.versions.find((item) => item.number === number);
	if (!version) throw new Error(`El plan v${number} no está en el estado del flujo`);
	return version;
};
const roundOf = (state: FlowState, number: number): PlanRound => {
	const round = state.plan?.rounds.find((item) => item.number === number);
	if (!round) throw new Error(`La ronda ${number} del plan no está en el estado del flujo`);
	return round;
};
const lastRound = (state: FlowState): PlanRound | undefined => state.plan?.rounds.at(-1);
/** Cuántos comentarios de personas trata una revisión de `plan`, como mucho: 3 lotes de `LOT`. El estado tiene topes por ronda (500 hallazgos, 200 comentarios que no piden nada) y los de los lentes
 * (hasta `MAX_VERIFIED`) ya ocupan lugar. Los que pasan de esto esperan, sin marcar: la ronda lo dice y los toma la próxima revisión que lea comentarios, la ronda siguiente de `plan` si la hay o, si no, la de `pr`. */
const PLAN_PEOPLE = 3 * LOT;
/** El material del pedido de las llamadas de `plan` (el Planificador, los lentes y el verificador): con el `id` de cada inferencia resuelta, para que una decisión del plan pueda citar la respuesta de la que se aparta («Se aparta de la respuesta a i2…»). Los otros steps lo reciben sin ids. */
const materialOf = (state: FlowState) => intakeMaterial(state, { ids: true });
/** Lo que reciben el Planificador y los lentes del pedido: el issue, sus comentarios, las inferencias, el triage y las indicaciones ya entregadas. */
const briefOf = (state: FlowState) => ({ issue: state.issue, material: materialOf(state), triage: state.triage, indications: state.indications, base: state.base.commit });
const issueUrl = (state: FlowState, comment: number) => `https://github.com/${state.repo}/issues/${state.issue.number}#issuecomment-${comment}`;

/** `plan`. true: el step terminó (ya pasó al que sigue); false: el flujo quedó pausado o esperando una respuesta. `askFirst`: la perilla `auto` pide confirmación antes de escribir el
 * plan (la pregunta es optativa: **No** lo saltea y sigue); `requested`: el /omi-flow que retoma es el sí a la primera pregunta de las rondas. */
export async function planStep(session: FlowSession, ctx: ExtensionContext, step: FlowStep, askFirst: boolean, signal: AbortSignal, requested: boolean): Promise<boolean> {
	const run: Run = { session, ctx, signal, step, max: maxRounds(step), lenses: omiLenses(step), workflows: [] };
	const first = session.current();
	if (!first.plan) {
		if (askFirst) {
			const lenses = run.lenses.length ? ` y los lentes (${run.lenses.join(", ")}) lo revisan, hasta ${run.max} ${run.max === 1 ? "ronda" : "rondas"}` : "";
			const answered = await ask(session, ctx, "plan", `Plan · issue #${first.issue.number}\n${first.triage ? `Triage: con plan · ${terminalSafe(first.triage.reason)}\n` : ""}El Planificador escribe el plan${lenses}.\n¿Escribo el plan?`, { optional: true, note: true }, signal);
			if (answered === "stop") return false;
			if (answered === "skip") {
				await session.save((s) => { s.skipped.push({ step: "plan", reason: "la persona no quiso el plan" }); moveOn(s, session.config(s)); });
				ctx.ui.notify(`Flujo #${first.issue.number} · plan salteado: la persona no quiso el plan.`, "info");
				return true;
			}
			await session.save((s) => { s.approved = "plan"; });
		}
		await writeFirst(run);
	}
	await publish(run);
	if (!hasLenses(step)) { await session.save((s) => moveOn(s, session.config(s))); return true; }
	return rounds(run, requested);
}

type Written = Extract<PlanReply, { ok: true }>;
/** Una llamada al Planificador, con su fila de Perfiles (vacía, el Orquestador) y las tools de lectura sobre la base fijada. Si lo que devuelve no se puede leer (no es el JSON, falta «Pasos»
 * o «Tests», pasa de lo que entra, o `check` lo rechaza), se reintenta una vez, diciéndole por qué; si vuelve a fallar, tira: el flujo pausa en `plan` y se puede retomar. Sin truncar. */
async function callPlanner(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal, call: { label: string; detail: string; fixing: boolean; user: (retry?: string) => string; check?: (reply: Written) => string | undefined }): Promise<Written> {
	const state = session.current(), tools = readKit({ runner: session.runner, worktree: state.mainRoot, commit: state.base.commit });
	let retry: string | undefined;
	for (let attempt = 1; ; attempt++) {
		const raw = await modelCall<string>(session, ctx, signal, {
			what: "plan (el Planificador)", label: call.label, detail: call.detail, row: PLANNER_ROW, system: plannerSystem(call.fixing), user: call.user(retry), tools,
			parse: (text) => text.trim() ? { ok: true, value: text } : { ok: false, reason: "la respuesta está vacía" },
		});
		const reply = parsePlanReply(raw, call.fixing), why = reply.ok ? call.check?.(reply) : reply.reason;
		if (reply.ok && !why) return reply;
		// El motivo puede traer texto del modelo (una ruta, un id): al mensaje de error y a la pausa va sin controles de terminal y con los secretos tapados.
		if (attempt >= 2) throw new Error(`El Planificador no devolvió un plan válido, ni con el motivo del rechazo: ${shorten(redact(terminalSafe(why!)), 600)}. /omi-flow lo reintenta.`);
		retry = why;
	}
}

/** Escribe la v1: el Planificador recibe el pedido, sus comentarios, las inferencias resueltas, el triage y las indicaciones (las que todavía no se entregaron le llegan ahora). */
async function writeFirst(run: Run): Promise<void> {
	const { session, ctx, signal } = run;
	const marked = await session.save((s) => { for (const item of s.indications) if (!item.delivered) { item.delivered = true; item.step = "plan"; } });
	const reply = await callPlanner(session, ctx, signal, { label: "escribiendo el plan", detail: "el Planificador lee el repo en la base fijada y escribe el plan.", fixing: false, user: (retry) => plannerUser(briefOf(marked), retry) });
	await session.save((s) => { s.plan = { versions: [{ number: 1, ...reply.plan }], rounds: [] }; });
	ctx.ui.notify(`Flujo #${marked.issue.number} · ${planTitle({ number: 1, steps: reply.plan.steps })}.`, "info");
}

/** El comentario «Plan vN» del issue: el que OMI ya publicó (su marcador lleva el id de este flujo y es de la cuenta que usa `gh`) o, si no hay, el que publica ahora. Sólo cuenta el de la
 * cuenta de OMI: cualquiera puede escribir un marcador, y la sección del issue puede enlazar a este comentario, así que uno ajeno no se toma por el plan. Si GitHub no dice quién es esa cuenta
 * (el token de una app) no se puede comprobar de quién es un comentario que ya está: `ownComment` tira y el flujo pausa en vez de creerle al marcador, con el mismo mensaje que la ronda y las respuestas
 * (`unknownAccount`). Un comentario nuevo se reconoce por el link que imprime `gh`. */
async function publishComment(run: Run, version: PlanVersion): Promise<{ id: number; url: string }> {
	const { session, ctx } = run, git = gitOf(run), state = session.current(), marker = PLAN_MARKER(state.id, version.number);
	const me = await viewer(git, state.mainRoot), listed = await issueComments(git, state.mainRoot, state.repo, state.issue.number);
	session.working(ctx, `publicando ${planTitle(version)}`, `publico ${planTitle(version)} en el issue #${state.issue.number}.`);
	const at = { where: `El issue #${state.issue.number}`, what: planTitle(version), flow: state.issue.number };
	const already = ownComment(listed, marker, me, at);
	if (already) return { id: already.id, url: issueUrl(state, already.id) };
	const target = { kind: "issue", number: state.issue.number } as const;
	let id = postedId(await postComment(git, state.mainRoot, state.repo, target, planComment(version, state.id), verifyPost(state.mainRoot, state.repo, target, marker, me, at)));
	// Sin el link que imprime `gh`, se lo busca por su marcador, y sólo si se sabe de quién es.
	if (id === undefined && me !== undefined) id = ownComment(await issueComments(git, state.mainRoot, state.repo, state.issue.number), marker, me, at)?.id;
	if (id === undefined) throw new Error(`Publiqué el comentario de ${planTitle(version)} pero no pude reconocerlo en el issue: /omi-flow lo vuelve a mirar antes de repetirlo.`);
	return { id, url: issueUrl(state, id) };
}

/** Publica la versión vigente del plan: su comentario «Plan vN» (si el issue no lo tiene ya, por su marcador) y la sección de OMI del issue. La sección lleva el plan entero; si GitHub
 * rechaza el cuerpo por largo (no se mide contra los 65 536 de la documentación: ése no es el tope real), lleva el link al comentario, que siempre tiene el plan entero. */
async function publish(run: Run): Promise<void> {
	const { session, ctx, signal } = run, version = currentPlan(session.current())!;
	if (!version.comment) {
		const comment = await publishComment(run, version);
		await session.save((s) => { versionOf(s, version.number).comment = comment; });
	}
	if (!versionOf(session.current(), version.number).published) {
		session.working(ctx, `escribiendo ${planTitle(version)} en el issue`);
		try { await writeSection(session, ctx, signal, sectionBlock(session.current())); }
		catch (error) {
			if (!bodyTooLong(error) || versionOf(session.current(), version.number).link) throw error;
			await session.save((s) => { versionOf(s, version.number).link = true; });
			await writeSection(session, ctx, signal, sectionBlock(session.current()));
			ctx.ui.notify(`Flujo #${session.current().issue.number} · ${planTitle(version)} no entra en el cuerpo del issue: la sección enlaza a su comentario.`, "warning");
		}
		await session.save((s) => { versionOf(s, version.number).published = true; });
	}
	session.working(ctx, undefined);
}

/** Las rondas de `plan`: revisar, publicar el comentario, corregir y publicar la versión nueva, hasta `max_rounds`. true: el step terminó; false: quedó pausado. */
async function rounds(run: Run, requested: boolean): Promise<boolean> {
	const { session, signal } = run;
	let yes = requested, fresh = false;
	for (;;) {
		signal.throwIfAborted();
		const round = lastRound(session.current());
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
			case "fixing": await correct(run, round, !fresh); fresh = false; break;
			case "fixed": await settle(run, round); if (await close(run, round)) return true; break;
		}
	}
}

/** Arranca la ronda siguiente: pregunta si `auto_review` es false y la deja en `review`. */
async function begin(run: Run, yes: boolean): Promise<"go" | "end" | "stop"> {
	const { session, ctx, signal } = run, state = session.current(), version = currentPlan(state)!, number = (state.plan?.rounds.length ?? 0) + 1;
	if (number > run.max) { await session.save((s) => moveOn(s, session.config(s))); return "end"; }
	if (!run.step.settings.auto_review && !yes) {
		const answered = await ask(session, ctx, "plan", `Revisión del plan · issue #${state.issue.number} · ronda ${number} de ${run.max}\n${planTitle(version)}\nLentes: ${run.lenses.join(", ")}\n¿Reviso el plan?`, { optional: true }, signal);
		if (answered === "stop") return "stop";
		if (answered === "skip") {
			await session.save((s) => { s.plan!.rounds.push({ number, version: version.number, stage: "done", findings: [], missing: [], skipped: true }); moveOn(s, session.config(s)); });
			ctx.ui.notify(`Flujo #${state.issue.number} · ronda ${number} del plan salteada: sigue sin revisarlo.`, "info");
			return "end";
		}
	}
	await session.save((s) => { s.plan!.rounds.push({ number, version: version.number, stage: "review", findings: [], missing: [] }); });
	return "go";
}

/** Cada lente revisa la versión del plan de la ronda, el verificador depura sus hallazgos y las personas con escritura aportan sus comentarios del issue: todo queda en la ronda.
 * false: ningún lente dio resultado y el flujo quedó pausado. */
async function review(run: Run, round: PlanRound): Promise<boolean> {
	const { session, ctx, signal } = run, state = session.current(), git = gitOf(run), version = versionOf(state, round.version), plan = { number: version.number, text: planPlain(version) };
	session.working(ctx, `revisando el plan con ${run.lenses.length} ${run.lenses.length === 1 ? "lente" : "lentes"}`, `reviso ${planTitle(version)} (ronda ${round.number} de ${run.max}) con ${run.lenses.join(", ")}.`);
	// El modelo de un lente que no está frena la revisión antes de gastar una sola llamada; el del verificador, no: lo resuelve `verifyRound`.
	const { profile } = resolveSessionProfile(await session.profiles.readCatalog(), sessionProfileName(ctx));
	const models = run.lenses.map((lens) => ({ lens, model: lensModel(ctx, profile, lens, "plan") }));
	const tools = readKit({ runner: session.runner, worktree: state.mainRoot, commit: state.base.commit });
	// Cada ronda lee los comentarios del issue que ninguna ronda trató y si editaron el pedido, una sola vez y antes de llamar a los lentes: ese momento es el corte. `readAt` es la hora en que terminó la lectura (no
	// en que empezó: la lectura son varias llamadas a GitHub, y uno que llega durante ella puede entrar): lo que llega después no pudo entrar, y la ronda lo publica así. Eso, y lo que pasa de `PLAN_PEOPLE`, queda sin
	// marcar y entra en la próxima revisión que lea comentarios (otra ronda de `plan` o la ronda de `pr`), si la hay.
	const people = await peopleComments(git, state.mainRoot, state.repo, { ...issueScope(state, true), handled: state.handled ?? [] });
	const clock = new Date(session.now()), readAt = Number.isNaN(clock.getTime()) ? undefined : localIso(clock);
	const results = await pooled(models, LENS_CALLS_AT_ONCE, async ({ lens, model }) => ({
		lens, result: await callLens(ctx, { lens, model, system: planLensSystem(lens), user: planLensUser({ issue: state.issue, material: materialOf(state), indications: state.indications, base: state.base.commit, plan }), tools, plan: true }, signal, session.lens),
	}));
	// Sin un solo resultado no hubo revisión: seguir sería implementar un plan que ningún lente leyó.
	if (!results.some(({ result }) => result.ok)) {
		session.working(ctx, undefined);
		const why = [...new Set(results.flatMap(({ result }) => result.ok ? [] : [result.reason]))].slice(0, 3).join("; ");
		await session.pause(ctx, `Ningún lente pudo revisar ${planTitle(version)} en la ronda ${round.number}: ${why}. Sin revisión no sigue; /omi-flow la reintenta.`);
		return false;
	}
	const ranked = numbered(results.flatMap(({ result }) => result.ok ? result.findings : [])), sent = ranked.slice(0, MAX_VERIFIED), left = ranked.length - sent.length;
	const reviewed = run.lenses.filter((lens) => results.some((item) => item.lens === lens && item.result.ok));
	const asked = people.slice(0, PLAN_PEOPLE), waiting = people.length - asked.length, brief = briefOf(state);
	// El primer lote lo clasifica el verificador junto con los hallazgos de los lentes; los demás, de a `LOT`, en llamadas propias.
	const checked = await verifyRound(run, round.number, sent, asked.slice(0, LOT), {
		where: `del ${planTitle(version)} (issue #${state.issue.number})`, system: planVerifierSystem(),
		user: (comments) => planVerifierUser({ issue: brief.issue, material: brief.material, indications: brief.indications, base: brief.base, plan, findings: sent, comments }),
	}, profile, tools);
	const classes = new Map(checked.classes);
	let unverified = checked.unverified;
	for (let at = LOT; at < asked.length; at += LOT) {
		const done = await classifyComments(run, asked.slice(at, at + LOT));
		for (const [key, kind] of done.classes) classes.set(key, kind);
		if (done.failed) unverified ??= done.failed.slice(0, 500);
	}
	const { enter, quiet } = sortByClass(asked, classes), found = checked.findings;
	// Lo que no entró espera a la próxima revisión que lea comentarios, y el aviso dice cuál es: otra ronda del plan (si ésta abre una corrección y quedan rondas) o la ronda de `pr` (si el flujo la revisa con lentes). Sin ninguna
	// de las dos, nadie los lee después: el aviso lo dice y no promete otra revisión.
	const prStep = session.config(state).steps.find((step) => step.id === "pr");
	const next = round.number < run.max && (found.some(opensRound) || enter.length > 0) ? "otra ronda del plan" : prStep && hasLenses(prStep) ? "la ronda de pr" : undefined;
	const one = waiting === 1;
	const fate = next
		? `${one ? "espera" : "esperan"} a la próxima revisión (${next})`
		: `${one ? "queda" : "quedan"} sin tratar ni marcar: no hay otra ronda del plan ni lentes en pr que ${one ? "lo lea" : "los lean"}`;
	const missing = [
		...(left ? [{ lens: "todos", reason: `${left} ${left === 1 ? "hallazgo" : "hallazgos"} de los lentes, los menos graves, ${left === 1 ? "queda afuera" : "quedan afuera"} de la ronda: pasa el tope de ${MAX_VERIFIED}` }] : []),
		...(waiting ? [{ lens: "todos", reason: `${waiting} ${one ? "comentario" : "comentarios"} de personas, los más nuevos: una revisión del plan trata hasta ${PLAN_PEOPLE} y ${fate}` }] : []),
		...results.flatMap(({ lens, result }) => result.ok ? [] : [{ lens, reason: result.reason.slice(0, 500) }]),
	];
	if (waiting) ctx.ui.notify(`Flujo #${state.issue.number} · hay ${people.length} comentarios de personas por tratar y una revisión del plan trata hasta ${PLAN_PEOPLE}: ${waiting} ${fate}, y la ronda lo dice.`, "warning");
	await session.save((s) => {
		const open = roundOf(s, round.number), unasked = unaskedOf(s, quiet, classes);
		open.findings = [...found, ...enter.map((person, index) => asFinding(person, `h${found.length + index + 1}`))]; open.missing = missing.slice(0, 50); open.stage = "found";
		if (readAt) open.readAt = readAt;
		if (reviewed.length) open.reviewed = reviewed.slice(0, 40);
		if (unasked.length) open.unasked = unasked;
		if (checked.discarded.length) open.discarded = checked.discarded;
		if (unverified) open.unverified = unverified;
		markHandled(s, asked);
	});
	session.working(ctx, undefined);
	return true;
}

/** Publica el comentario de la ronda en el issue (si ya no está, por su marcador) y decide: corregir o sólo anotar. Con `auto_fix` en false pregunta antes de corregir. */
async function decide(run: Run, round: PlanRound, yes: boolean): Promise<"fix" | "noted" | "stop"> {
	const { session, ctx, signal } = run, state = session.current(), git = gitOf(run);
	if (!round.commented) {
		session.working(ctx, `publicando la ronda ${round.number} del plan en el issue #${state.issue.number}`);
		const marker = PLAN_ROUND_MARKER(state.id, round.number), me = await viewer(git, state.mainRoot), at = { where: `El issue #${state.issue.number}`, what: `la ronda ${round.number} del plan`, flow: state.issue.number };
		if (!published(await issueComments(git, state.mainRoot, state.repo, state.issue.number), marker, me, at)) {
			// Sin la cuenta de OMI ni el link que imprime `gh` no hay cómo reconocer lo que se publicó: no se da por comentado. Al retomar, el marcador que ya está pausa en vez de repetirse.
			const target = { kind: "issue", number: state.issue.number } as const;
			const link = await postComment(git, state.mainRoot, state.repo, target, planRoundComment(round, run.max, state.id), verifyPost(state.mainRoot, state.repo, target, marker, me, at));
			if (me === undefined && postedId(link) === undefined) throw new Error(`Publiqué el comentario de la ronda ${round.number} del plan pero no pude reconocerlo en el issue #${state.issue.number}: /omi-flow lo vuelve a mirar antes de repetirlo.`);
		}
		await session.save((s) => { roundOf(s, round.number).commented = true; });
		session.working(ctx, undefined);
	}
	const opening = round.findings.filter(opensRound), last = round.number >= run.max;
	if (last || !opening.length) {
		const why = last ? "es la última revisión del plan y sólo anota: el Implementador lo recibe como se revisó" : "no abre ronda";
		await session.save((s) => { const open = roundOf(s, round.number); for (const finding of open.findings) if (finding.comment && !finding.outcome) finding.outcome = { fixed: false, note: why }; open.stage = "fixed"; });
		return "noted";
	}
	if (!run.step.settings.auto_fix && !yes) {
		const told = state.indications.filter((item) => !item.delivered).length;
		const answered = await ask(session, ctx, "plan", `Corrección del plan · issue #${state.issue.number} · ronda ${round.number} de ${run.max}\n${opening.length} ${opening.length === 1 ? "hallazgo abre" : "hallazgos abren"} ronda${told ? ` · ${told === 1 ? "tu indicación le llega" : `tus ${told} indicaciones le llegan`} al Planificador` : ""}\n¿Lo corrijo?`, { note: true }, signal);
		if (answered !== "yes") return "stop";
	}
	await session.save((s) => { roundOf(s, round.number).stage = "fixing"; });
	return "fix";
}

/** El Planificador corrige el plan: recibe el plan vigente, los hallazgos que abrieron la ronda (también los comentarios de personas) y las indicaciones, y devuelve el plan nuevo con
 * qué cambió y por qué, y qué hizo con cada hallazgo. Con algo corregido sale una versión nueva; si rechaza todos con su porqué no cambia nada y no hay versión nueva. `resumed`:
 * la corrección se retoma. */
async function correct(run: Run, round: PlanRound, resumed: boolean): Promise<void> {
	const { session, ctx, signal } = run, first = session.current(), version = versionOf(first, round.version), opening = round.findings.filter(opensRound);
	const marked = await session.save((s) => { for (const item of s.indications) if (!item.delivered) { item.delivered = true; item.step = "plan"; item.round = round.number; } });
	const reply = await callPlanner(session, ctx, signal, {
		label: `corrigiendo el plan (ronda ${round.number})`, detail: `el Planificador corrige ${planTitle(version)} con ${opening.length === 1 ? "el hallazgo" : `los ${opening.length} hallazgos`} de la ronda ${round.number}${resumed ? " (retomo la corrección)" : ""}.`, fixing: true,
		user: (retry) => plannerFixUser(briefOf(marked), version, round.number, opening, retry),
		check: (written) => {
			const problems = handledProblems({ findings: opening }, written.handled);
			if (problems.length) return `tenés que decir qué hiciste con cada hallazgo de la ronda (handled: id, fixed, note y, en un comentario de una persona, severity): ${problems.join("; ")}`;
			// Sin qué cambió, el historial de la versión nueva («Plan v2 · …») mostraría el texto del hallazgo y no lo que se modificó.
			const bare = written.handled.filter((item) => item.fixed && !item.note?.trim()).map((item) => item.id);
			if (bare.length) return `decime qué cambiaste en el plan por cada hallazgo corregido (note): falta en ${bare.join(", ")}`;
			// Un comentario de una persona entra con severidad `unknown` y el Planificador se la asigna; un `low` se anota y no da una versión nueva del plan.
			const lows = written.handled.filter((item) => item.fixed && item.severity === "low" && opening.some((finding) => finding.id === item.id && finding.comment)).map((item) => item.id);
			if (lows.length) return `dijiste que corregiste ${lows.join(", ")} pero le asignaste severity low: un low se anota y no se corrige. Respondé con fixed false y el motivo en note`;
			const claimed = written.handled.filter((item) => item.fixed).map((item) => item.id);
			return claimed.length && samePlan(written.plan, version) ? `dijiste que corregiste ${claimed.join(", ")} pero el plan es el mismo: hacé el cambio, o respondé con fixed false y el motivo en note` : undefined;
		},
	});
	const fixed = reply.handled.some((item) => item.fixed);
	await session.save((s) => {
		const open = roundOf(s, round.number), plan = s.plan!;
		applyHandled(open, reply.handled);
		if (fixed) {
			const number = plan.versions.at(-1)!.number + 1;
			const notes = reply.handled.filter((item) => item.fixed).flatMap((item) => {
				const finding = open.findings.find((one) => one.id === item.id);
				return finding ? [{ from: (finding.comment ? `@${finding.comment.author}` : lensesOf(finding).join(", ")).slice(0, 100), text: redact(item.note?.trim() || shorten(finding.text, 300)).slice(0, 2000) }] : [];
			});
			plan.versions.push({ number, ...reply.plan, change: { summary: reply.summary ?? "corregí el plan", notes: notes.slice(0, 100) } });
			open.fixed = number;
		}
		open.stage = "fixed";
	});
}

/** Después de la ronda: publica la versión nueva, si salió una, y responde cada comentario de una persona con lo que se hizo. */
async function settle(run: Run, round: PlanRound): Promise<void> {
	if (round.fixed !== undefined) await publish(run);
	await answer(run, round);
}

/** Responde en el issue cada comentario de una persona de la ronda: «Corregido en Plan v2» o «No lo cambio porque …». Una respuesta ya publicada (su marcador está en el issue) no se repite. */
async function answer(run: Run, round: PlanRound): Promise<void> {
	const { session, ctx } = run, state = session.current(), git = gitOf(run);
	const me = await viewer(git, state.mainRoot);
	session.working(ctx, "respondiendo los comentarios del issue", `respondo en el issue #${state.issue.number} los comentarios que tenían que responderse.`);
	for (const finding of roundOf(session.current(), round.number).findings) {
		const comment = finding.comment;
		if (!comment || finding.replied) continue;
		const at = { where: `El issue #${state.issue.number}`, what: `su respuesta al comentario ${comment.key}`, flow: state.issue.number };
		const marker = REPLY_MARKER(comment.key), target = { kind: "issue", number: state.issue.number } as const;
		const already = published(await issueComments(git, state.mainRoot, state.repo, state.issue.number), marker, me, at);
		try { if (!already) await postComment(git, state.mainRoot, state.repo, target, planReplyBody(finding, roundOf(session.current(), round.number).fixed), verifyPost(state.mainRoot, state.repo, target, marker, me, at)); }
		catch (error) {
			// Un comentario borrado o una conversación bloqueada: no hay a quién responder, y reintentar trabaría el flujo acá.
			if (!unreachable(error)) throw error;
			ctx.ui.notify(`Flujo #${state.issue.number} · no pude responder el comentario de @${comment.author} (${comment.key}): ${error instanceof Error ? error.message : "error"}. Sigo sin esa respuesta.`, "warning");
		}
		await session.save((s) => { const one = roundOf(s, round.number).findings.find((item) => item.id === finding.id); if (one) one.replied = true; });
	}
	session.working(ctx, undefined);
}

/** La ronda terminó. Sin versión nueva no hay otro plan que revisar y `plan` termina; con una, sigue la ronda siguiente. */
async function close(run: Run, round: PlanRound): Promise<boolean> {
	const ends = round.fixed === undefined;
	await run.session.save((s) => { roundOf(s, round.number).stage = "done"; if (ends) moveOn(s, run.session.config(s)); });
	return ends;
}
