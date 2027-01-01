import { Logger } from "@/shared/services/Logger"
import type { StreamingResponseHandler } from "./grpc-handler"
import type { Controller } from "./index"

/**
 * Streaming subscriptions grouped by the controller (session) that opened them.
 *
 * Each webview subscribes through its own controller, so an event sent for one controller
 * reaches only that session's webview. Sending without a target broadcasts to every session,
 * which is what hosts with a single session (CLI, standalone) rely on.
 */
export class SessionSubscriptions<T> {
	private readonly byController = new Map<Controller, Set<StreamingResponseHandler<T>>>()

	/**
	 * @param name Used in error logs to identify the stream
	 */
	constructor(private readonly name: string) {}

	/**
	 * Register a subscription for a controller.
	 * @returns A function that removes the subscription
	 */
	add(controller: Controller, responseStream: StreamingResponseHandler<T>): () => void {
		let streams = this.byController.get(controller)
		if (!streams) {
			streams = new Set()
			this.byController.set(controller, streams)
		}
		streams.add(responseStream)
		return () => this.remove(controller, responseStream)
	}

	private remove(controller: Controller, responseStream: StreamingResponseHandler<T>): void {
		const streams = this.byController.get(controller)
		if (!streams) {
			return
		}
		streams.delete(responseStream)
		if (streams.size === 0) {
			this.byController.delete(controller)
		}
	}

	/**
	 * Remove every subscription a controller holds (called when its session is disposed).
	 */
	removeController(controller: Controller): void {
		this.byController.delete(controller)
	}

	/**
	 * Number of active subscriptions, for one controller or across all of them.
	 */
	size(controller?: Controller): number {
		if (controller) {
			return this.byController.get(controller)?.size ?? 0
		}
		let total = 0
		for (const streams of this.byController.values()) {
			total += streams.size
		}
		return total
	}

	/**
	 * Send a message to one controller's subscribers, or to every subscriber when no target is given.
	 * A subscription whose send fails is removed.
	 */
	async send(message: T, target?: Controller): Promise<void> {
		const recipients: Array<[Controller, StreamingResponseHandler<T>]> = []
		for (const [controller, streams] of this.byController) {
			if (target && controller !== target) {
				continue
			}
			for (const responseStream of streams) {
				recipients.push([controller, responseStream])
			}
		}

		await Promise.all(
			recipients.map(async ([controller, responseStream]) => {
				try {
					await responseStream(
						message,
						false, // Not the last message
					)
				} catch (error) {
					Logger.error(`Error sending ${this.name} event:`, error)
					this.remove(controller, responseStream)
				}
			}),
		)
	}
}
