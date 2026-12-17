// La espera del CI del step `merge`: mira los checks del HEAD del PR cada 20 s, hasta 30 min. Quien llama decide si
// permite un reintento de los jobs fallidos y si mergea.
import { setTimeout as sleep } from "node:timers/promises";
import { GitHubError, type Check } from "./github.ts";

/** Cada cuánto se mira, hasta cuándo, cuánto se espera a que aparezca algún check y cuántas lecturas fallidas seguidas se
 * toleran (los errores definitivos de `gh` cortan sin volver a sondear). Los tests pasan un reloj falso; `now` es monotónico.
 * `workflowMs` y `workflowFindMs` son de los lentes de workflow de `pr` (#174, workflow-lens.ts), que miran el mismo reloj: hasta cuándo se espera cada run desde su disparo y cuánto
 * de eso se le da para aparecer en la lista de runs. También acotan cada operación de GitHub de ese lente: una que no responde no deja la ronda esperando. */
export interface CiPolicy { pollMs: number; limitMs: number; noChecksMs: number; tolerated: number; workflowMs: number; workflowFindMs: number; now: () => number; sleep: (milliseconds: number, signal: AbortSignal) => Promise<void> }
export const CI_POLICY: CiPolicy = {
	pollMs: 20_000, limitMs: 30 * 60_000, noChecksMs: 60_000, tolerated: 2, workflowMs: 25 * 60_000, workflowFindMs: 2 * 60_000,
	now: () => performance.now(), sleep: (milliseconds, signal) => sleep(milliseconds, undefined, { signal }),
};

/** passed: todos en verde. none: el PR no tiene checks (pasó `noChecksMs` sin que aparezca ninguno). failed: alguno en rojo.
 * expired: se venció el plazo con checks pendientes. stopped: el PR dejó de esperar el CI (por ejemplo, se cerró o entró en conflicto). */
export type CiOutcome = "passed" | "none" | "failed" | "expired" | "stopped";
/** `names`: los checks en rojo (failed) o los que no se confirmaron a tiempo (expired). */
export interface CiResult<T> { pull: T; outcome: CiOutcome; names: string[] }
export interface CiPorts<T> {
	signal: AbortSignal;
	read: () => Promise<T>;
	/** El PR ya no espera el CI: la espera termina con `stopped` y quien llama ve qué pasó. */
	stop: (pull: T) => boolean;
	/** Si se autorizó el reintento, pide una sola ronda cuando todos los checks terminaron y cada fallo apunta a un run. */
	rerun?: (runs: readonly number[], deadline: number) => Promise<void>;
	/** Si este SHA ya consumió la ronda, un rollup vacío no alcanza para decidir. */
	requireChecks?: boolean;
	/** Qué se espera y cuánto va. Ej.: «`CI / tests` en curso», «2 min de 30». */
	progress: (waiting: string, elapsed: string) => void;
}

export const minutes = (milliseconds: number) => Math.floor(milliseconds / 60_000);
// Los nombres vienen de GitHub: sin backticks. Hasta 4, y «y N más».
const quote = (name: string) => `\`${name.replace(/`/g, "'")}\``;
export function listed(names: readonly string[]): string {
	const unique = [...new Set(names)], shown = unique.slice(0, 4).map(quote);
	if (unique.length > 4) return `${shown.join(", ")} y ${unique.length - 4} más`;
	return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} y ${shown.at(-1)}` : shown.join("");
}
const names = (checks: readonly Check[]) => checks.map((check) => check.name);
const failuresOf = (checks: readonly Check[]) => checks.filter((check) => check.state === "failed");

export function summarizeCi(checks: readonly Check[]): string {
	const failed = failuresOf(checks), total = checks.length, pending = checks.filter((check) => check.state === "pending").length;
	if (failed.length) return `CI en rojo: ${failed.length === 1 ? "falló" : "fallaron"} ${listed(names(failed))}.`;
	if (pending) return `CI en curso: ${total - pending} de ${total} checks terminaron.`;
	return total ? `CI en verde (${total} ${total === 1 ? "check" : "checks"}).` : "GitHub todavía no informó ningún check de CI.";
}

/** Una llamada por run fallido, o ninguna si algún fallo no tiene un run de Actions. */
export function failedRuns(checks: readonly Check[]): number[] {
	const runs = new Set<number>();
	for (const check of checks) {
		if (check.state !== "failed") continue;
		if (!check.actions) return [];
		runs.add(check.actions.runId);
	}
	return [...runs];
}

/** Lee el PR hasta que el CI decida. Con permiso de reintento, espera a que termine el CI antes de decidir qué hacer con el primer rojo.
 * Una vez usada la ronda, cualquier rojo nuevo corta enseguida, igual que un `gh` definitivo o una cancelación.
 * Para otros fallos de lectura se toleran hasta `tolerated` seguidos. */
export async function waitForCi<T extends { checks: readonly Check[] }>(policy: CiPolicy, ports: CiPorts<T>): Promise<CiResult<T>> {
	const started = policy.now(), deadline = started + policy.limitMs;
	let failures = 0, sawChecks = ports.requireChecks ?? false;
	const { rerun } = ports, retried = new Map<string, string>(), observations = new Set<string>();
	for (;;) {
		ports.signal.throwIfAborted();
		let pull: T | undefined;
		try { pull = await ports.read(); failures = 0; }
		catch (error) { ports.signal.throwIfAborted(); if (error instanceof GitHubError || ++failures > policy.tolerated) throw error; }
		const now = policy.now();
		if (pull) {
			if (ports.stop(pull)) return { pull, outcome: "stopped", names: [] };
			sawChecks ||= pull.checks.length > 0;
			const stale = (check: Check) => check.actions !== undefined && observations.has(check.actions.observation);
			const failed = failuresOf(pull.checks).filter((check) => !stale(check));
			const pending = names(pull.checks.filter((check) => check.state === "pending" || (check.state === "failed" && stale(check))));
			// Un check homónimo de otro origen o run no confirma que el job reintentado pasó.
			if (retried.size) {
				const shown = new Set(pull.checks.map((check) => check.actions?.job));
				for (const [job, name] of retried) if (!shown.has(job)) pending.push(name);
			}
			if (failed.length) {
				if (!rerun || retried.size) return { pull, outcome: "failed", names: names(failed) };
				if (!pending.length) {
					const runs = failedRuns(failed);
					if (!runs.length || now >= deadline) return { pull, outcome: "failed", names: names(failed) };
					await rerun(runs, deadline);
					if (policy.now() >= deadline) return { pull, outcome: "expired", names: names(failed) };
					for (const check of failed) if (check.actions) {
						retried.set(check.actions.job, check.name);
						observations.add(check.actions.observation);
					}
					continue;
				}
			} else if (!pending.length) {
				if (retried.size && now >= deadline) return { pull, outcome: "expired", names: [...retried.values()] };
				if (pull.checks.length) return { pull, outcome: "passed", names: [] };
				if (!sawChecks && now - started >= policy.noChecksMs) return { pull, outcome: "none", names: [] };
			}
			if (now >= deadline) return { pull, outcome: "expired", names: pending };
			ports.progress(pending.length ? `${listed(pending)} en curso` : "que GitHub informe los checks", `${minutes(now - started)} min de ${minutes(policy.limitMs)}`);
		}
		await policy.sleep(Math.max(0, Math.min(policy.pollMs, deadline - now)), ports.signal);
	}
}
