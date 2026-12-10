// Las tools del Implementador de OMI Flow (#133, decisión 2). No hay bash: omi_flow_gates corre los comandos que declara
// `.omi/flow.json`, omi_flow_git sólo lee y omi_flow_done cierra el step. OMI corre los gates y, si pasan, commitea.
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { failureOutput, green, runCommands, runLines } from "../../flow/gates.ts";
import { changedFiles, commitPaths, headOf, readDiff, readLog, readStatus } from "../../flow/git.ts";
import { moveOn, stepOf } from "../../flow/steps.ts";
import type { FlowSession } from "./session.ts";

const CONVENTIONAL = /^(feat|fix|refactor|test|docs|style|chore|ci|build|perf|revert)(\([a-z0-9-]+\))?!?: \S.{0,180}$/;
const DIFF_PART = 40000;
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });

/** El flujo de la sesión con el Implementador trabajando; si no, la tool no corre. */
function implementing(session: FlowSession) {
	const state = session.state;
	if (!state || state.status !== "running" || state.step !== "implementation" || state.stage !== "working" || !session.implementing) throw new Error("Sólo el Implementador de un flujo de OMI Flow usa esta tool, mientras trabaja en implementation.");
	return { state, settings: stepOf(session.config(state), "implementation").settings, checkout: { root: state.worktree, commonDir: state.commonDir }, git: { runner: session.runner } };
}

export function registerFlowTools(pi: ExtensionAPI, session: FlowSession): void {
	pi.registerTool({
		name: "omi_flow_gates", label: "Flow: gates", defaultActive: false, executionMode: "sequential",
		description: "Corre los gates de .omi/flow.json en el worktree (o el setup, con which: setup) y devuelve el resultado y la salida de los que fallan. No gasta intentos ni cierra el step: para eso, omi_flow_done.",
		promptSnippet: "Correr los gates (o el setup) del flujo en el worktree",
		parameters: Type.Object({ which: Type.Optional(Type.Union([Type.Literal("gates"), Type.Literal("setup")])) }, { additionalProperties: false }),
		async execute(_id, input, signal) {
			const { settings, checkout, state } = implementing(session);
			const which = input.which ?? "gates", commands = (which === "setup" ? settings.setup : settings.gates) ?? [];
			if (!commands.length) return text(`.omi/flow.json no declara ${which === "setup" ? "setup" : "gates"}.`);
			const runs = await runCommands(checkout, commands, which === "setup" ? "setup" : "gate", signal ?? new AbortController().signal, { ...session.gates, now: session.now });
			const lines = runLines(runs, which === "gates" ? state.baseline : []);
			return { content: [{ type: "text", text: [...lines, ...(green(runs) ? [] : ["", failureOutput(runs)])].join("\n") }], details: undefined, isError: !green(runs) };
		},
	});
	pi.registerTool({
		name: "omi_flow_git", label: "Flow: git", defaultActive: false, annotations: { readOnlyHint: true },
		description: "Muestra el estado del worktree: git status, los commits del flujo y, con diff: true, el diff contra la base (incluye los archivos nuevos). Un diff grande llega por partes: part (desde 1) pide otra. Sólo lectura.",
		promptSnippet: "Ver status, diff contra la base y commits del worktree",
		parameters: Type.Object({ diff: Type.Optional(Type.Boolean()), part: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }),
		async execute(_id, input, signal) {
			const { state, git } = implementing(session), g = { ...git, ...(signal ? { signal } : {}) };
			const out = [`Status:\n${(await readStatus(g, state.worktree)).trim() || "(limpio)"}`, `Commits del flujo:\n${(await readLog(g, state.worktree, state.base.commit)).trim() || "(ninguno)"}`];
			if (input.diff || input.part) {
				const diff = await readDiff(g, state.worktree, state.base.commit), total = Math.max(1, Math.ceil(diff.length / DIFF_PART)), part = input.part ?? 1;
				if (part > total) throw new Error(`El diff tiene ${total} parte(s)`);
				out.push(`Diff contra la base (parte ${part} de ${total}):\n${diff.slice((part - 1) * DIFF_PART, part * DIFF_PART) || "(sin cambios)"}`);
			}
			return text(out.join("\n\n"));
		},
	});
	pi.registerTool({
		name: "omi_flow_done", label: "Flow: cerrar el step", defaultActive: false, executionMode: "sequential",
		description: "Cierra implementation. OMI corre los gates: si pasan, commitea lo que cambiaste (no lo que dejen los gates) con tu mensaje y el flujo sigue al PR; si no, gasta un intento y te devuelve la salida. message: commit convencional de una línea (feat: …, fix: …), que también titula el PR. summary: qué cambia y por qué, para el cuerpo del PR.",
		promptSnippet: "Cerrar implementation: OMI corre los gates, commitea y sigue",
		parameters: Type.Object({ message: Type.String({ maxLength: 200 }), summary: Type.String({ maxLength: 8000 }) }, { additionalProperties: false }),
		async execute(_id, input, signal, _update, ctx) {
			const { state, settings, checkout, git } = implementing(session);
			const message = input.message.trim(), max = settings.max_attempts ?? 3;
			if (!CONVENTIONAL.test(message) || message.includes("\n")) throw new Error("message tiene que ser un commit convencional de una línea: tipo(scope)?: resumen, con tipo feat, fix, refactor, test, docs, style, chore, ci, build, perf o revert.");
			const g = { ...git, ...(signal ? { signal } : {}) };
			// Lo que cambió el Implementador, antes de que los gates dejen artefactos (coverage, builds) que nadie revisó.
			const artifacts = new Set(state.artifacts ?? []);
			const changed = (await changedFiles(g, state.worktree)).filter((file) => !artifacts.has(file));
			const runs = await runCommands(checkout, settings.gates ?? [], "gate", signal ?? new AbortController().signal, { ...session.gates, now: session.now });
			// Cortar los gates no es un cierre en rojo: no gasta un intento.
			if (signal?.aborted) throw new Error("Se cortaron los gates: no cuenta como intento.");
			if (!green(runs)) {
				const attempts = state.attempts + 1, left = max - attempts;
				await session.save((s) => { s.attempts = attempts; s.gates = runs; });
				const report = [`Los gates no pasan (intento ${attempts} de ${max}):`, ...runLines(runs, state.baseline), "", failureOutput(runs)].join("\n");
				if (left > 0) return { content: [{ type: "text", text: `${report}\n\nTe quedan ${left} ${left === 1 ? "intento" : "intentos"}. Corregí y volvé a cerrar con omi_flow_done.` }], details: undefined, isError: true };
				session.yielded = true;
				await session.pause(ctx, `Los gates siguen en rojo después de ${max} intentos:\n${runLines(runs, state.baseline).join("\n")}`);
				return { content: [{ type: "text", text: `${report}\n\nSe agotaron los intentos: el flujo quedó pausado para la persona.` }], details: undefined, isError: true, terminate: true };
			}
			// Una indicación de la persona que llegó mientras corrían los gates (c en el panel) espera en la cola de Pi, y Pi sigue
			// el turno aunque la tool pida terminar: el Implementador trabajaría con el step ya cerrado y el commit hecho (#146).
			if (ctx.hasPendingMessages()) {
				await session.save((s) => { s.gates = runs; });
				return { content: [{ type: "text", text: "Los gates pasan, pero la persona te dejó una indicación mientras corrían: te llega ahora. Atendela y volvé a cerrar con omi_flow_done; esto no gasta un intento." }], details: undefined };
			}
			const leftovers = (await changedFiles(g, state.worktree)).filter((file) => !changed.includes(file) && !artifacts.has(file));
			let sha: string;
			// Un commit que no sale es un problema de Git o del worktree, no del cambio: el flujo se pausa con el motivo.
			try { sha = await commitPaths(g, state.worktree, state.branch, message, changed) ?? await headOf(g, state.worktree); }
			catch (error) {
				session.yielded = true;
				await session.pause(ctx, `Los gates pasan pero OMI no pudo commitear: ${error instanceof Error ? error.message : String(error)}`);
				return { content: [{ type: "text", text: "OMI no pudo commitear: el flujo quedó pausado para la persona. Terminá el turno." }], details: undefined, isError: true, terminate: true };
			}
			if (sha === state.base.commit) throw new Error("No hay cambios en el worktree: no hay nada que commitear ni publicar. Si el pedido no necesita cambios, explicalo y terminá el turno sin tools.");
			const config = session.config(state);
			// Lo que dejaron estos gates tampoco es de la persona: no frena el borrado del worktree al terminar.
			await session.save((s) => { s.gates = runs; s.commit = { sha, message, summary: input.summary.trim().slice(0, 8000) }; s.artifacts = [...new Set([...s.artifacts ?? [], ...leftovers])].slice(0, 2000); moveOn(s, config); });
			session.yielded = true;
			const left = leftovers.length ? ` No entraron en el commit ${leftovers.length === 1 ? "un archivo que dejaron" : `${leftovers.length} archivos que dejaron`} los gates: ${leftovers.slice(0, 10).join(", ")}${leftovers.length > 10 ? "…" : ""}.` : "";
			return { content: [{ type: "text", text: `Gates en verde${runs.length ? ` (${runs.length})` : ""}. OMI commiteó ${sha.slice(0, 7)} · ${message}.${left} El flujo sigue sin vos: terminá el turno.` }], details: undefined, terminate: true };
		},
	});
}
