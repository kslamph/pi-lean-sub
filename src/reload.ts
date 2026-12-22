import * as fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Runs live in this process, so they can outlast the extension instance that pi discards on /reload. */
interface Handoff<T> {
	version: string;
	manager: T;
	/** Stops unfinished runs and returns their ids. Runs on the code that created the manager, so any later version can call it. */
	stop: () => Promise<string[]>;
	expiry: NodeJS.Timeout;
}

// Shared by all loaded copies of this module; keep the shape of Handoff compatible or change the key.
const HANDOFFS = Symbol.for("pi-lean-sub.reload-handoff.v1");
/** Stop the runs if no new instance claims them, e.g. because the extension failed to load. */
const EXPIRY_MS = 60_000;

/** Read once at load: after an upgrade on disk, the old instance must still report its own version. */
const VERSION = (JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

function handoffs<T>(): Map<string, Handoff<T>> {
	const store = globalThis as { [HANDOFFS]?: Map<string, Handoff<T>> };
	return (store[HANDOFFS] ??= new Map());
}

/** Park a manager for the next extension instance of the same session. */
export function parkForReload<T>(ctx: ExtensionContext, manager: T, stop: () => Promise<string[]>, version = VERSION, expiryMs = EXPIRY_MS): void {
	const key = ctx.sessionManager.getSessionId();
	const expiry = setTimeout(() => {
		handoffs().delete(key);
		void stop();
	}, expiryMs);
	expiry.unref();
	handoffs<T>().set(key, { version, manager, stop, expiry });
}

/** Take over the parked manager. A manager from another version is not reused, since its code may not match; the caller must stop it. */
export function claimAfterReload<T>(ctx: ExtensionContext, version = VERSION): { manager: T } | { stop: () => Promise<string[]> } | undefined {
	const key = ctx.sessionManager.getSessionId();
	const parked = handoffs<T>().get(key);
	if (!parked) return undefined;
	handoffs().delete(key);
	clearTimeout(parked.expiry);
	return parked.version === version ? { manager: parked.manager } : { stop: parked.stop };
}
