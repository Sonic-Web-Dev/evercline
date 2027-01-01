import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active worktrees button clicked subscriptions, grouped by the session that opened them
const activeWorktreesButtonClickedSubscriptions = new SessionSubscriptions<Empty>("worktrees button clicked")

/**
 * Subscribe to worktrees button clicked events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToWorktreesButtonClicked(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<Empty>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = activeWorktreesButtonClickedSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(
			requestId,
			cleanup,
			{ type: "worktrees_button_clicked_subscription" },
			responseStream,
		)
	}
}

/**
 * Remove every worktrees button clicked subscription held by a controller (called when its session is disposed)
 */
export function removeWorktreesButtonClickedSubscriptions(controller: Controller): void {
	activeWorktreesButtonClickedSubscriptions.removeController(controller)
}

/**
 * Send a worktrees button clicked event to a session's subscribers
 * @param controller The session whose webview should show the worktrees view; omit to send to every session
 */
export async function sendWorktreesButtonClickedEvent(controller?: Controller): Promise<void> {
	await activeWorktreesButtonClickedSubscriptions.send(Empty.create({}), controller)
}
