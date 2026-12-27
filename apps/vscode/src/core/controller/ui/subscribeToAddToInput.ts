import type { EmptyRequest, String as ProtoString } from "@shared/proto/cline/common"
import { getRequestRegistry, type StreamingResponseHandler } from "../grpc-handler"
import type { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active addToInput subscriptions, grouped by the session that opened them
const activeAddToInputSubscriptions = new SessionSubscriptions<ProtoString>("addToInput")

/**
 * Subscribe to addToInput events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToAddToInput(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<ProtoString>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = activeAddToInputSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "addToInput_subscription" }, responseStream)
	}
}

/**
 * Remove every addToInput subscription held by a controller (called when its session is disposed)
 */
export function removeAddToInputSubscriptions(controller: Controller): void {
	activeAddToInputSubscriptions.removeController(controller)
}

/**
 * Send an addToInput event to a session's subscribers
 * @param text The text to add to the input
 * @param controller The session whose chat input should receive the text; omit to send to every session
 */
export async function sendAddToInputEvent(text: string, controller?: Controller): Promise<void> {
	const event: ProtoString = {
		value: text,
	}
	await activeAddToInputSubscriptions.send(event, controller)
}
