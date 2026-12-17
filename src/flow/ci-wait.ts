// La espera del CI del step `merge`: mira los checks del HEAD del PR cada 20 s, hasta 30 min. Quien llama decide si
// permite un reintento de los jobs fallidos y si mergea.
import { setTimeout as sleep } from "node:timers/promises";
import { GitHubError, type Check } from "./github.ts";
import type { CiCheck } from "./state.ts";

/** Cada cuánto se mira, hasta cuándo, cuánto se espera a que aparezca algún check y cuántas lecturas fallidas seguidas se
 * toleran (los errores definitivos de `gh` cortan sin volver a sondear). Los tests pasan un reloj falso; `now` es monotónico.
 * `workflowMs` y `workflowFindMs` son de los lentes de workflow de `pr` (#174, workflow-lens.ts), que miran el mismo reloj: hasta cuándo se espera cada run desde su disparo y cuánto
 * de eso se le da para aparecer en la lista de runs. También acotan cada operación de GitHub de ese lente: una que no responde no deja la ronda esperando. */
export interface CiPolicy { pollMs: number; limitMs: number; noChecksMs: number; tolerated: number; workflowMs: number; workflowFindMs: number; now: () => number; sleep: (milliseconds: number, signal: AbortSignal) => Promise<void> }
export const CI_POLICY: CiPolicy = {
	pollMs: 20_000, limitMs: 30 * 60_000, noChecksMs: 60_000, tolerated: 2, workflowMs: 25 * 60_000, workflowFindMs: 2 * 60_000,
	now: () => performance.now(), sleep: (milliseconds, signal) => sleep(milliseconds, undefined, { signal }),
};

/** `late`: todos en verde, pero la lectura llegó fuera de plazo. `expired`: venció con pendientes (o sin un rollup concluyente).
 * `names`: los checks rojos o pendientes (de la última lectura válida si `readFailed`). `deadline`: el mismo vencimiento para la verificación final. */
export type CiResult<T> = { deadline: number; names: string[] } & (
	{ outcome: "stopped"; pull: T } | { outcome: "failed"; detail?: string } | { outcome: "expired"; readFailed?: true } | { outcome: "passed" | "none" | "late" }
);
export type SeenChecks = Map<string, CiCheck>;
export interface CiPorts<T> {
	signal: AbortSignal;
	read: () => Promise<T>;
	/** El PR ya no espera el CI: la espera termina con `stopped` y quien llama ve qué pasó. */
	stop: (pull: T) => boolean;
	/** Registro del SHA: quien llama puede sembrarlo con lo visto antes de esperar. */
	seen?: SeenChecks;
	saveSeen?: () => Promise<void>;
	/** Valida los runs y guarda la reserva con `seen` (ya incluye las observaciones rojas) antes del primer pedido. */
	rerun?: (runs: readonly number[], failedNames: readonly string[], deadline: number) => Promise<void>;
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

/** Suma obligaciones sin borrar las que GitHub dejó de mostrar. */
export function rememberChecks(seen: SeenChecks, checks: readonly Check[]): boolean {
	let changed = false;
	for (const { key, name } of checks) if (!seen.has(key)) { seen.set(key, { key, name }); changed = true; }
	return changed;
}

/** Sólo una observación nueva y con inicio puede resolver un check reintentado, cualquiera sea su estado. */
export function evaluateCi(seen: SeenChecks, checks: readonly Check[]): Check[] {
	const shown = new Map(checks.map((check) => [check.key, check]));
	return [...seen.values()].map(({ key, name, rerun }) => {
		const check = shown.get(key);
		if (!check) return { key, name, state: "pending", url: "", startedAt: "" };
		const stale = rerun && (!check.startedAt || (check.startedAt === rerun.startedAt && check.url === rerun.url));
		return stale ? { ...check, state: "pending" } : check;
	});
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
	const started = policy.now(), deadline = started + policy.limitMs, seen = ports.seen ?? new Map<string, CiCheck>();
	let failures = 0, rerun = ports.rerun;
	let lastPending: string[] = [];
	for (;;) {
		ports.signal.throwIfAborted();
		let pull: T | undefined;
		try { pull = await ports.read(); failures = 0; }
		catch (error) { ports.signal.throwIfAborted(); if (error instanceof GitHubError || ++failures > policy.tolerated) throw error; }
		const now = policy.now();
		if (!pull) {
			if (now >= deadline) return { outcome: "expired", names: lastPending, deadline, readFailed: true };
		} else {
			if (ports.stop(pull)) return { pull, outcome: "stopped", names: [], deadline };
			if (rememberChecks(seen, pull.checks)) await ports.saveSeen?.();
			ports.signal.throwIfAborted();
			const checks = evaluateCi(seen, pull.checks), failed = failuresOf(checks), pending = names(checks.filter((check) => check.state === "pending"));
			lastPending = pending;
			if (failed.length) {
				if (!rerun) return { outcome: "failed", names: names(failed), deadline };
				if (!pending.length) {
					const runs = failedRuns(failed);
					if (!runs.length || now >= deadline) return { outcome: "failed", names: names(failed), deadline, detail: !runs.length
						? "No reintenté ningún job: hay fallos sin run de GitHub Actions." : "No reintenté ningún job: se venció el plazo del CI." };
					for (const { key, name, url, startedAt } of failed) seen.set(key, { key, name, rerun: { url, startedAt } });
					await rerun(runs, names(failed), deadline);
					if (policy.now() >= deadline) return { outcome: "expired", names: names(failed), deadline };
					rerun = undefined;
					continue;
				}
			} else if (!pending.length && checks.length) {
				return { outcome: now >= deadline ? "late" : "passed", names: [], deadline };
			}
			if (now >= deadline) return { outcome: "expired", names: pending, deadline };
			if (!seen.size && now - started >= policy.noChecksMs) return { outcome: "none", names: [], deadline };
			ports.progress(pending.length ? `${listed(pending)} en curso` : "que GitHub informe los checks", `${minutes(now - started)} min de ${minutes(policy.limitMs)}`);
		}
		await policy.sleep(Math.max(0, Math.min(policy.pollMs, deadline - policy.now())), ports.signal);
	}
}
