import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active chatButtonClicked subscriptions, grouped by the session that opened them
const activeChatButtonClickedSubscriptions = new SessionSubscriptions<Empty>("chatButtonClicked")

/**
 * Subscribe to chatButtonClicked events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToChatButtonClicked(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<Empty>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = activeChatButtonClickedSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "chatButtonClicked_subscription" }, responseStream)
	}
}

/**
 * Remove every chatButtonClicked subscription held by a controller (called when its session is disposed)
 */
export function removeChatButtonClickedSubscriptions(controller: Controller): void {
	activeChatButtonClickedSubscriptions.removeController(controller)
}

/**
 * Send a chatButtonClicked event to a session's subscribers
 * @param controller The session whose webview should show the chat view; omit to send to every session
 */
export async function sendChatButtonClickedEvent(controller?: Controller): Promise<void> {
	await activeChatButtonClickedSubscriptions.send(Empty.create({}), controller)
}
