import type {
	ActiveEventSubscription,
	EventSubscribeRequest,
	EventUnsubscribeTarget,
	PiMcpEventsHandle,
} from "./events.ts";

/** Per-server runtime subscriptions, independent of config and the lifetime of a connection. */
export class DynamicSubscriptions {
	/** Remember a request only after the live handle accepts it. */
	async subscribe(
		_handle: PiMcpEventsHandle,
		_request: EventSubscribeRequest,
	): ReturnType<PiMcpEventsHandle["subscribe"]> {
		throw new Error("DynamicSubscriptions.subscribe is not implemented");
	}

	/** A missing target returns false and leaves replay state intact. */
	unsubscribe(_handle: PiMcpEventsHandle, _target: EventUnsubscribeTarget): boolean {
		throw new Error("DynamicSubscriptions.unsubscribe is not implemented");
	}

	/** Forget a server-terminated stream without issuing another unsubscribe. */
	terminated(_subscription: ActiveEventSubscription): void {
		throw new Error("DynamicSubscriptions.terminated is not implemented");
	}

	/** Replay in insertion order on the replacement connection; propagate the first failure. */
	async replay(_handle: PiMcpEventsHandle): Promise<void> {
		throw new Error("DynamicSubscriptions.replay is not implemented");
	}
}
