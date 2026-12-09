// Un runner para leer GitHub con `gh`, acotado: 15 s por llamada, salida de hasta 2 MiB y sin shell. Marca lo que
// conviene reintentar (timeouts, conexiones caídas) y lo que se cortó por tamaño.
import { execFile } from "node:child_process";
import type { Runner, CommandResult } from "./exec.ts";
import { childEnvironment } from "./process-environment.ts";

export const MAX_GITHUB_READ_BYTES = 2 * 1024 * 1024;
export interface ReadResult extends CommandResult { truncated?: boolean; transient?: boolean }
export const boundedGitHubRunner: Runner = { run(command, args, options = {}) {
	return new Promise<ReadResult>(done => {
		execFile(command, args, { cwd: options.cwd, signal: options.signal, timeout: 15000, killSignal: "SIGKILL", maxBuffer: MAX_GITHUB_READ_BYTES, windowsHide: true,
			env: childEnvironment({ ...process.env, ...options.env }) }, (error, stdout, stderr) => {
				const code = error && "code" in error ? error.code : undefined;
				done({ code: error ? 1 : 0, stdout, stderr,
					...(code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? { truncated: true } : {}),
					...(error && /timeout|ECONNRESET|EAI_AGAIN/.test(String(code)) ? { transient: true } : {}) });
			});
	});
} };
