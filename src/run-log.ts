import * as fs from "node:fs";

const LOG_MAX_BYTES = 2 * 1024 * 1024;

export function appendLogBounded(logFile: string, chunk: string): void {
	try {
		const stat = fs.existsSync(logFile) ? fs.statSync(logFile) : undefined;
		if (stat && stat.size >= LOG_MAX_BYTES) return;
		fs.appendFileSync(logFile, chunk, "utf8");
	} catch {
		// Best-effort log write
	}
}

export function readLogTail(logFile: string, maxBytes = 16_384): string {
	const capped = Math.min(Math.max(256, maxBytes), 51_200);
	if (!fs.existsSync(logFile)) return "(no log file)";
	const stat = fs.statSync(logFile);
	if (stat.size === 0) return "(empty log)";
	const start = Math.max(0, stat.size - capped);
	const fd = fs.openSync(logFile, "r");
	try {
		const buf = Buffer.alloc(stat.size - start);
		fs.readSync(fd, buf, 0, buf.length, start);
		const prefix = start > 0 ? `[showing last ${buf.length} of ${stat.size} bytes]\n` : "";
		return prefix + buf.toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}
