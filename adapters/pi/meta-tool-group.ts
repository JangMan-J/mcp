import type { Exposure } from "./config.ts";
import type { ExtensionAPI, ToolExposure } from "./pi-api.ts";

interface MetaToolServer {
	readonly name: string;
	readonly status: string;
	readonly enabled?: boolean;
}

/** One exposure history per independently registered group, e.g. resource subscriptions. */
export class MetaToolGroup<S extends MetaToolServer> {
	constructor(
		_pi: ExtensionAPI,
		_names: readonly string[],
		_supports: (server: S) => boolean,
	) {}

	/**
	 * Register on exposure changes, skipping initially hidden groups. Only connected,
	 * enabled servers count. Map codemode to deferred and drop this group's active
	 * names after leaving direct exposure. Registration errors propagate to the caller.
	 */
	sync(
		_states: readonly S[],
		_exposures: ReadonlyMap<string, Exposure>,
		_register: (exposure: ToolExposure) => void,
	): void {
		throw new Error("MetaToolGroup.sync is not implemented");
	}
}
