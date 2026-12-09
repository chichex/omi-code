// Un cambio de sesión a la vez entre extensiones, en memoria del proceso: el regreso al repo principal hace trabajo largo
// antes de switchSession, con el agente en reposo. Sin imports de Pi en tiempo de carga: el workspace lo importa antes de
// que launchTui fije PI_CODING_AGENT_DIR.
let switching: string | undefined;
/** Devuelve cómo liberarlo, o undefined si ya hay otro en curso. */
export function holdSessionSwitch(owner: string): (() => void) | undefined {
	if (switching) return undefined;
	switching = owner; let released = false;
	return () => { if (!released) { released = true; switching = undefined; } };
}
export const sessionSwitchOwner = (): string | undefined => switching;
