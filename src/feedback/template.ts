import type { FeedbackCategory } from "./protocol.ts";

const TEMPLATES = {
	commands: { area: "Command execution", symptom: "Commands run through OMI Code failed repeatedly.", investigate: "Check command runner timeouts, exit status handling and how failures are surfaced in the chat." },
	editing: { area: "File editing", symptom: "OMI Code could not complete file edits or writes after repeated attempts.", investigate: "Check whether edit conflicts and write errors give the agent and user enough information to recover." },
	search: { area: "Workspace search", symptom: "OMI Code's search or file discovery failed repeatedly.", investigate: "Check error handling and guidance when the search tools cannot complete." },
} satisfies Record<FeedbackCategory, { area: string; symptom: string; investigate: string }>;

export function feedbackReport(category: FeedbackCategory): { title: string; body: string } {
	const { area, symptom, investigate } = TEMPLATES[category];
	return { title: `[Automatic feedback] ${area} failures`, body: `**Possible symptom:** ${symptom}\n\n**Suggested triage:** ${investigate}\n\nThis is an estimated signal, not a confirmed defect. No session or workspace content was attached.` };
}
