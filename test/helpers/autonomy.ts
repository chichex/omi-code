// Una decisión de OMI ya registrada, para armar su comentario en un PR falso. Ej.: autonomyEntry("autonomy:1", "Siguió sin rondas").
import type { AutonomyEntry } from "../../src/harness/autonomy.ts";

export const autonomyEntry = (id: string, detail: string, extra: Partial<AutonomyEntry> = {}): AutonomyEntry =>
	({ id, brake: "rounds-exhausted", rule: "rendirse", choice: "pasar a Land con los hallazgos que quedan anotados", detail, phase: "pr", at: "2026-12-01T00:00:00Z", ...extra });
