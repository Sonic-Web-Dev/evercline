import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active subscriptions, grouped by the session that opened them
const activeRelinquishControlSubscriptions = new SessionSubscriptions<Empty>("relinquish control")

/**
 * Subscribe to relinquish control events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToRelinquishControl(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<Empty>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = activeRelinquishControlSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "relinquish_control_subscription" }, responseStream)
	}
}

/**
 * Remove every relinquish control subscription held by a controller (called when its session is disposed)
 */
export function removeRelinquishControlSubscriptions(controller: Controller): void {
	activeRelinquishControlSubscriptions.removeController(controller)
}

/**
 * Send a relinquish control event to a session's subscribers
 * @param controller The session whose webview should regain control; omit to send to every session
 */
export async function sendRelinquishControlEvent(controller?: Controller): Promise<void> {
	await activeRelinquishControlSubscriptions.send(Empty.create({}), controller)
}
