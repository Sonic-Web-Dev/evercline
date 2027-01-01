import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active mcpButtonClicked subscriptions, grouped by the session that opened them
const activeMcpButtonClickedSubscriptions = new SessionSubscriptions<Empty>("mcpButtonClicked")

/**
 * Subscribe to mcpButtonClicked events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToMcpButtonClicked(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<Empty>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = activeMcpButtonClickedSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "mcpButtonClicked_subscription" }, responseStream)
	}
}

/**
 * Remove every mcpButtonClicked subscription held by a controller (called when its session is disposed)
 */
export function removeMcpButtonClickedSubscriptions(controller: Controller): void {
	activeMcpButtonClickedSubscriptions.removeController(controller)
}

/**
 * Send a mcpButtonClicked event to a session's subscribers
 * @param controller The session whose webview should show the MCP view; omit to send to every session
 */
export async function sendMcpButtonClickedEvent(controller?: Controller): Promise<void> {
	await activeMcpButtonClickedSubscriptions.send(Empty.create({}), controller)
}
