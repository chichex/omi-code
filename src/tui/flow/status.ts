// Lo que la terminal (rex, OSC 7501) sabe de OMI mientras el flujo trabaja por su cuenta (#153). Pi reporta `working` sólo durante
// un turno del modelo o una compactación; mientras OMI corre el setup, los gates, el push o espera el CI, reporta `done` y rex
// muestra la pestaña terminada con el flujo trabajando. Una extensión no puede reportar `working` (sólo `blocked`), así que el
// panel del flujo lo escribe por la terminal de la `tui` que recibe.
//
// Lo difícil es devolverle el estado a Pi. Su reporter no repite lo último que reportó: si fue `done`, al bajar el panel no lo
// escribe de nuevo y rex se quedaría en `working`. Por eso, mientras OMI trabaja se intercepta `setProgramStatus`: lo que Pi
// reporta se anota y sólo se escribe si no tapa lo que hace OMI (una pregunta o un turno del modelo sí se ven), y al terminar se
// escribe lo último de Pi.
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";

const STATES: readonly string[] = ["idle", "working", "blocked", "done", "error"];
/** Sin estado: la terminal quita lo que mostraba. */
const CLEAR: ProgramStatus = { state: "clear" };

/** Lo último que escribió Pi. ProcessTerminal lo guarda (`programStatus`) para repetirlo al reiniciarse, y es la única manera de
 * saberlo antes de interceptar. Sin él (otra terminal, otra versión de Pi), se parte de que no hay nada reportado. */
function latest(terminal: Terminal): ProgramStatus | undefined {
	const value = (terminal as { programStatus?: unknown }).programStatus;
	const state = (value as { state?: unknown } | null | undefined)?.state;
	return typeof state === "string" && STATES.includes(state) ? value as ProgramStatus : undefined;
}

export class FlowStatus {
	private terminal: Terminal | undefined;
	/** Cómo estaba `setProgramStatus` en la terminal antes de interceptarla. */
	private own: PropertyDescriptor | undefined;
	private hook: Terminal["setProgramStatus"] | undefined;
	/** Escribe en la terminal sin pasar por la intercepción. */
	private write: ((status: ProgramStatus) => void) | undefined;
	/** Lo último que reportó Pi; undefined: nada. */
	private pi: ProgramStatus | undefined;
	/** Lo que quedó escrito en la terminal. */
	private written = "";
	/** Lo que hace OMI, para rex; undefined: no trabaja. */
	private message: string | undefined;

	/** OMI trabaja: la terminal lo ve con `message`. Una terminal sin `setProgramStatus` (otro TUI) no se toca. */
	engage(terminal: Terminal | undefined, message: string): void {
		if (!terminal || typeof terminal.setProgramStatus !== "function") return;
		if (this.terminal !== terminal) {
			// Otra terminal (no pasa con un solo TUI): la anterior queda con lo de Pi.
			this.release();
			this.attach(terminal);
		}
		this.message = message;
		this.flush();
	}

	/** Lo que hace OMI cambió. */
	update(message: string): void {
		if (this.message === undefined || message === this.message) return;
		this.message = message;
		this.flush();
	}

	/** OMI dejó de trabajar: la terminal vuelve a lo último que reportó Pi, aunque Pi no lo repita. */
	release(): void {
		if (!this.terminal) return;
		this.message = undefined;
		this.flush();
		this.detach();
	}

	private attach(terminal: Terminal): void {
		const original = terminal.setProgramStatus;
		const write = (status: ProgramStatus): void => { original.call(terminal, status); };
		const hook = (status: ProgramStatus): void => {
			// Ya soltada, o interceptada por otro encima de ésta: lo de Pi pasa tal cual.
			if (this.hook !== hook) { write(status); return; }
			this.pi = status.state === "clear" ? undefined : status;
			this.flush();
		};
		this.terminal = terminal; this.own = Object.getOwnPropertyDescriptor(terminal, "setProgramStatus"); this.hook = hook; this.write = write;
		this.pi = latest(terminal);
		this.written = JSON.stringify(this.pi ?? CLEAR);
		terminal.setProgramStatus = hook;
	}

	private detach(): void {
		const terminal = this.terminal;
		if (!terminal) return;
		// Si otro interceptó encima de éste, se lo deja: lo de Pi le pasa por acá tal cual.
		if (terminal.setProgramStatus === this.hook) {
			if (this.own) Object.defineProperty(terminal, "setProgramStatus", this.own);
			else delete (terminal as Partial<Terminal>).setProgramStatus;
		}
		this.terminal = undefined; this.own = undefined; this.hook = undefined; this.write = undefined; this.pi = undefined;
	}

	/** Pi manda cuando espera a la persona (una pregunta) o cuando trabaja él (un turno, una compactación); en lo demás, mientras OMI
	 * trabaja, es OMI. */
	private shown(): ProgramStatus {
		const pi = this.pi;
		if (this.message === undefined || pi?.state === "blocked" || pi?.state === "working") return pi ?? CLEAR;
		return { state: "working", ...(pi?.app ? { app: pi.app } : {}), message: this.message };
	}

	private flush(): void {
		const status = this.shown(), key = JSON.stringify(status);
		if (key === this.written) return;
		this.written = key;
		this.write?.(status);
	}
}
