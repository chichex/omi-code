// Los comentarios de personas que llegan tarde (#151): `merge` los mira antes del PUT, los clasifica el verificador y, según lo que encuentra, vuelve
// a `pr` para otra ronda, anota y responde en la última, o pausa. Nunca mergea con un pedido sin tratar: ante un tope, pausa y la persona decide.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { minutes } from "../../flow/ci-wait.ts";
import { editBody, editComment, issueComments, postComment, viewer } from "../../flow/github-comments.ts";
import { markHandled, peopleComments, rememberClasses, sortByClass, type Person } from "../../flow/people.ts";
import { pullRequestBody } from "../../flow/pr-body.ts";
import { ROUND_MARKER, roundComment } from "../../flow/review-comment.ts";
import type { Round } from "../../flow/state.ts";
import { workflowLenses } from "../../flow/workflow-lens.ts";
import { answer, asFinding, classifyComments, gitOf, hasLenses, issueScope, LOT, maxRounds, omiLenses, ownComment, roundOf, roundsOf, unaskedOf, UnknownAccount, verifyPost, type Run } from "./review.ts";
import type { FlowSession } from "./session.ts";

/** El tope de hallazgos por ronda del estado (`findings` del schema de la ronda). */
const ROUND_MAX_FINDINGS = 500;
/** Cuántos comentarios que no piden nada guarda una ronda, como mucho (`unasked` del schema de la ronda). */
const UNASKED_MAX = 200;

/** Qué sigue en `merge`: `pr` (hay otra ronda para tratar lo que llegó), `paused` (el flujo quedó pausado con el motivo: no se mergea) o `merge`
 * (nada que lo frene). */
export type Late = "pr" | "paused" | "merge";

/** Los comentarios que no piden nada, ya anotados en `round` (que ya está publicada), se muestran donde se lee la ronda: OMI edita su comentario y el
 * cuerpo del PR. Sin identidad comprobable (`viewer` no dice quién es OMI) y con un comentario con el marcador de la ronda, no se sabe si es suyo: ni lo edita ni publica otro, y el flujo pausa
 * (`ownComment` tira `UnknownAccount`; es la misma regla de la ronda y las respuestas) y no mergea. true: los dos se actualizaron. Un fallo ordinario de GitHub se avisa y no frena (es información,
 * no el merge): devuelve false y quien llama deja los comentarios sin marcar, así la próxima lectura los vuelve a mostrar. */
async function showQuiet(run: Run, round: Round): Promise<boolean> {
	const { session, ctx, signal } = run, state = session.current(), git = gitOf(run), pr = state.pr!.number;
	let shown = true;
	const attempt = async (what: string, work: () => Promise<void>) => {
		try { await work(); }
		catch (error) { signal.throwIfAborted(); if (error instanceof UnknownAccount) throw error; shown = false; ctx.ui.notify(`Flujo #${state.issue.number} · no pude actualizar ${what} del PR #${pr}: ${error instanceof Error ? error.message : "error"}. Queda pendiente para la próxima lectura.`, "warning"); }
	};
	await attempt("el comentario de la ronda", async () => {
		const me = await viewer(git, state.mainRoot), body = roundComment(roundOf(state, round.number), run.max);
		const marker = ROUND_MARKER(round.number), at = { where: `El PR #${pr}`, what: `la ronda ${round.number} de pr`, flow: state.issue.number };
		const mine = ownComment(await issueComments(git, state.mainRoot, state.repo, pr), marker, me, at);
		if (mine) await editComment(git, state.mainRoot, state.repo, mine.id, body);
		else {
			const target = { kind: "pr", number: pr } as const;
			await postComment(git, state.mainRoot, state.repo, target, body, verifyPost(state.mainRoot, state.repo, target, marker, me, at));
		}
	});
	await attempt("el cuerpo", () => editBody(git, state.mainRoot, state.repo, pr, pullRequestBody(state)));
	return shown;
}

/** `merge` mira, antes del PUT, los comentarios de personas con escritura que ninguna ronda trató: los que llegaron después de la
 * última, o los que no entraron en ella. Los clasifica el verificador (#151), en lotes de `LOT`, hasta agotar los pendientes: uno que no
 * pide nada («Corregido en abc1234») ni abre otra ronda ni se responde; queda anotado en la ronda y, cuando el comentario de la ronda y el cuerpo
 * del PR ya lo muestran, en `handled`; y se avisa. Después vuelve a leer, y si llegó uno mientras clasificaba lo trata igual, hasta que una
 * lectura no traiga nada nuevo: el tope es de tiempo (el del CI, `ci.limitMs`), no de lecturas, y se mira antes de cada lote. Si de los demás
 * quedan rondas, el flujo vuelve a `pr` para otra (`pr`) y guarda la clase de cada uno: la ronda no los clasifica de nuevo. Si no, se anotan en
 * la última y se responden. Ante un tope, el flujo pausa (`paused`) y la persona decide: se acabó el tiempo con comentarios sin tratar, la
 * última ronda no tiene lugar para un pedido o la lista de lo que no pide nada no tiene lugar para otro. Nada de eso se marca como leído. En un flujo con plan, también lee los comentarios del
 * issue (`issueScope`): lo que `plan` y las rondas de `pr` no alcanzaron a tratar no se pierde. Una respuesta tardía que quedó pendiente (el flujo pausó antes de publicarla, ver `UnknownAccount`) se completa al retomar,
 * antes de leer: su comentario ya está en `handled` y no se vuelve a leer. */
export async function lateComments(session: FlowSession, ctx: ExtensionContext, signal: AbortSignal): Promise<Late> {
	const first = session.current(), step = session.config(first).steps.find((item) => item.id === "pr"), last = roundsOf(first).at(-1), pr = first.pr;
	if (!step || !pr || !last || last.skipped || !hasLenses(step)) return "merge";
	const max = maxRounds(step), run: Run = { session, ctx, signal, step, max, lenses: omiLenses(step), workflows: workflowLenses(step) }, another = roundsOf(first).length < max;
	const entering: Person[] = [], listed: Person[] = [], seen = new Set<string>(), began = session.ci.now(), pauses: string[] = [];
	let silent = 0, crowded = 0, tired = false;
	if (roundOf(first, last.number).findings.some((finding) => finding.comment && !finding.replied)) await answer(run, roundOf(first, last.number));
	reading: for (;;) {
		const state = session.current();
		const pending = await peopleComments(gitOf(run), state.mainRoot, state.repo, { pr: pr.number, ...issueScope(state, false), handled: [...state.handled ?? [], ...seen] });
		if (!pending.length) break;
		for (let at = 0; at < pending.length; at += LOT) {
			// Antes de cada lote, no sólo entre lecturas: una con cientos de comentarios no sigue clasificando mucho después del tope. Lo que falta no se marca.
			if (session.ci.now() - began >= session.ci.limitMs) { tired = true; break reading; }
			const lot = pending.slice(at, at + LOT), { classes } = await classifyComments(run, lot), { enter, quiet } = sortByClass(lot, classes);
			let shown: Person[] = [], added = 0;
			await session.save((s) => {
				// La clase de cada uno queda guardada: la ronda siguiente no los clasifica de nuevo, y uno que no entra en la lista tampoco se vuelve a clasificar.
				rememberClasses(s, new Map(lot.flatMap((person) => classes.has(person.key) ? [[person.key, classes.get(person.key)!] as const] : [])));
				shown = []; added = 0;
				if (!quiet.length) return;
				// Los que no piden nada quedan anotados en la ronda, sin repetir uno que una lectura anterior ya anotó y todavía no se mostró.
				const open = roundOf(s, last.number), have = new Set((open.unasked ?? []).map((item) => item.key));
				const room = Math.max(0, UNASKED_MAX - have.size), fresh = quiet.filter((person) => !have.has(person.key)).slice(0, room);
				open.unasked = [...open.unasked ?? [], ...unaskedOf(s, fresh, classes)];
				shown = quiet.filter((person) => have.has(person.key) || fresh.includes(person)); added = fresh.length;
			});
			listed.push(...shown); silent += added; crowded += quiet.length - shown.length; entering.push(...enter);
			for (const person of lot) seen.add(person.key);
			// Con otra ronda por delante, uno que entra alcanza para volver a `pr`: ella clasifica el resto.
			if (another && entering.length) break reading;
		}
	}
	const number = session.current().issue.number;
	if (silent) ctx.ui.notify(`Flujo #${number} · ${silent === 1 ? "hay un comentario que no pide nada" : `hay ${silent} comentarios que no piden nada`}: no ${silent === 1 ? "entra" : "entran"} en ninguna ronda y nadie ${silent === 1 ? "lo" : "los"} responde.`, "info");
	// Recién cuando el comentario de la ronda y el cuerpo del PR lo muestran queda leído: si GitHub falla, la próxima lectura lo vuelve a mostrar.
	if (listed.length && await showQuiet(run, last)) await session.save((s) => markHandled(s, listed));
	const many = entering.length === 1 ? "un comentario" : `${entering.length} comentarios`;
	if (entering.length && another) {
		// El sí de merge era para el commit de antes, y la ronda nueva puede cambiarlo: merge vuelve a preguntar.
		await session.save((s) => { s.step = "pr"; s.stage = "pending"; delete s.approved; });
		ctx.ui.notify(`Flujo #${number} · hay ${many} que ninguna ronda trató: vuelve a pr para otra.`, "info");
		return "pr";
	}
	if (entering.length) {
		// Sin otra ronda, se anotan en la última y se responden. Los que no entran en el estado de la ronda no se anotan ni se responden: pausa.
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
		if (left) pauses.push(`${left === 1 ? "Un comentario de una persona no entra" : `${left} comentarios de personas no entran`} en la ronda ${last.number}: ya tiene ${ROUND_MAX_FINDINGS} hallazgos, el tope del estado, y no quedan rondas (max_rounds: ${max}). OMI no mergea con un pedido sin tratar: decidí vos; mergearlo en GitHub también cuenta.`);
		else ctx.ui.notify(`Flujo #${number} · hay ${many} que ninguna ronda trató y no quedan rondas: queda anotado en el PR y merge sigue.`, "warning");
	}
	if (crowded) pauses.push(`${crowded === 1 ? "Un comentario que no pide nada no entra" : `${crowded} comentarios que no piden nada no entran`} en la lista de la ronda ${last.number} (tope: ${UNASKED_MAX}): no se marcan como leídos y nadie los ve en el PR. OMI no mergea así: decidí vos; mergearlo en GitHub también cuenta.`);
	if (tired) pauses.push(`Siguen llegando comentarios de personas al PR #${pr.number}: pasaron ${minutes(session.ci.limitMs)} min leyéndolos y todavía quedan comentarios sin tratar. OMI no mergea sin saber que ya no llega nada: /omi-flow los vuelve a leer; mergearlo en GitHub también cuenta.`);
	if (!pauses.length) return "merge";
	await session.pause(ctx, pauses.join("\n"));
	return "paused";
}
