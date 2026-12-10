// Lo que el flujo le cuenta al workspace (#133): a qué flujo está atada la sesión y qué hace OMI por su cuenta. Sin esto, el
// pie decía «Listo» y la bienvenida «Repo principal» mientras OMI corría el setup y los gates del flujo en su worktree.
// busy: el panel del flujo tiene la pantalla (#145). Es un diálogo de Pi, pero no espera una decisión de la persona.
export const FLOW_EVENT = "omi:flow";
export interface FlowView { issue: number; worktree: string; branch: string; work?: string; busy?: true }
export interface FlowEvent { flow: FlowView | undefined }

/** El flujo del evento, validado: el bus es del proceso y no se confía en su forma. */
export function flowView(event: unknown): FlowView | undefined {
	const flow = (event as { flow?: unknown } | undefined)?.flow as Partial<FlowView> | undefined;
	if (!flow || !Number.isInteger(flow.issue) || typeof flow.worktree !== "string" || typeof flow.branch !== "string") return undefined;
	return { issue: flow.issue!, worktree: flow.worktree, branch: flow.branch, ...(typeof flow.work === "string" ? { work: flow.work } : {}), ...(flow.busy === true ? { busy: true as const } : {}) };
}
