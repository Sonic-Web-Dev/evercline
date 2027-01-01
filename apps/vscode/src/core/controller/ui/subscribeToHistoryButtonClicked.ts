import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active history button clicked subscriptions, grouped by the session that opened them
const activeHistoryButtonClickedSubscriptions = new SessionSubscriptions<Empty>("history button clicked")

/**
 * Subscribe to history button clicked events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToHistoryButtonClicked(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<Empty>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = activeHistoryButtonClickedSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "history_button_clicked_subscription" }, responseStream)
	}
}

/**
 * Remove every history button clicked subscription held by a controller (called when its session is disposed)
 */
export function removeHistoryButtonClickedSubscriptions(controller: Controller): void {
	activeHistoryButtonClickedSubscriptions.removeController(controller)
}

/**
 * Send a history button clicked event to a session's subscribers
 * @param controller The session whose webview should show the history view; omit to send to every session
 */
export async function sendHistoryButtonClickedEvent(controller?: Controller): Promise<void> {
	await activeHistoryButtonClickedSubscriptions.send(Empty.create({}), controller)
}
