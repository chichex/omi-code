import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isFeedbackCategory, type FeedbackCategory } from "./protocol.ts";

const DAY = 86_400_000;
const DEDUP = 7 * DAY;
const MAX_BYTES = 4096;
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
type Attempts = Partial<Record<FeedbackCategory, number>>;
const hasCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const owned = (entry: { uid: number; mode: number }) => (!process.getuid || entry.uid === process.getuid()) && (entry.mode & 0o077) === 0;

async function readBounded(file: FileHandle): Promise<string> {
	const bytes = Buffer.alloc(MAX_BYTES + 1);
	let length = 0;
	while (length < bytes.length) {
		const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
		if (bytesRead === 0) break;
		length += bytesRead;
	}
	if (length > MAX_BYTES) throw new Error("Registro de feedback demasiado grande");
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
}

async function readAttempts(path: string): Promise<Attempts> {
	let file: FileHandle;
	try { file = await open(path, READ); } catch (error) { if (hasCode(error, "ENOENT")) return {}; throw error; }
	try {
		const entry = await file.stat();
		if (!entry.isFile() || !owned(entry) || entry.nlink !== 1 || entry.size > MAX_BYTES) throw new Error("Registro de feedback inseguro");
		const raw: unknown = JSON.parse(await readBounded(file));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Registro de feedback inválido");
		const attempts: Attempts = {};
		for (const [key, value] of Object.entries(raw)) {
			if (!isFeedbackCategory(key) || !timestamp(value)) throw new Error("Registro de feedback inválido");
			attempts[key] = value;
		}
		return attempts;
	} finally { await file.close(); }
}

async function writeAttempts(dir: string, path: string, attempts: Attempts, signal: AbortSignal | undefined): Promise<void> {
	const temp = join(dir, `.${randomUUID()}.tmp`);
	const file = await open(temp, CREATE, 0o600);
	try {
		try { await file.writeFile(JSON.stringify(attempts) + "\n"); await file.sync(); } finally { await file.close(); }
		signal?.throwIfAborted();
		await rename(temp, path);
		const parent = await open(dir, READ);
		try { await parent.sync(); } finally { await parent.close(); }
	} finally { await unlink(temp).catch(() => {}); }
}

export type FeedbackReservation = "reserved" | "limited" | "unavailable" | "skipped";

/** Reserva antes del envío. Un intento fallido o sin respuesta consume cuota. */
export async function reserveFeedbackAttempt(agentDir: string, category: unknown, now: number, signal?: AbortSignal): Promise<FeedbackReservation> {
	if (!isFeedbackCategory(category) || !timestamp(now) || signal?.aborted) return "skipped";
	const dir = join(agentDir, "feedback");
	const lockPath = join(dir, "attempts.lock");
	try {
		// La ruta del agente debe existir y no atravesar enlaces, ni siquiera en un ancestro.
		if (await realpath(agentDir) !== resolve(agentDir)) return "unavailable";
		try { await mkdir(dir, { mode: 0o700 }); } catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
		const entry = await lstat(dir);
		if (!entry.isDirectory() || !owned(entry)) return "unavailable";
		// Dos procesos no reservan el mismo intervalo. Un lock abandonado no se roba.
		const lock = await open(lockPath, CREATE, 0o600);
		try {
			const path = join(dir, "attempts.json");
			const attempts = await readAttempts(path);
			const times = Object.values(attempts);
			if (times.some(at => now < at)) return "unavailable";
			if (times.some(at => now - at < DAY) || now - (attempts[category] ?? -Infinity) < DEDUP) return "limited";
			const recent = Object.fromEntries(Object.entries(attempts).filter(([, at]) => now - at < DEDUP));
			await writeAttempts(dir, path, { ...recent, [category]: now }, signal);
			return signal?.aborted ? "skipped" : "reserved";
		} finally {
			try { await lock.close(); } finally { await unlink(lockPath); }
		}
	} catch { return signal?.aborted ? "skipped" : "unavailable"; }
}
