import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import type { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active settings button clicked subscriptions, grouped by the session that opened them
const activeSettingsButtonClickedSubscriptions = new SessionSubscriptions<Empty>("settings button clicked")

/**
 * Subscribe to settings button clicked events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToSettingsButtonClicked(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<Empty>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = activeSettingsButtonClickedSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "settings_button_clicked_subscription" }, responseStream)
	}
}

/**
 * Remove every settings button clicked subscription held by a controller (called when its session is disposed)
 */
export function removeSettingsButtonClickedSubscriptions(controller: Controller): void {
	activeSettingsButtonClickedSubscriptions.removeController(controller)
}

/**
 * Send a settings button clicked event to a session's subscribers
 * @param controller The session whose webview should show the settings view; omit to send to every session
 */
export async function sendSettingsButtonClickedEvent(controller?: Controller): Promise<void> {
	await activeSettingsButtonClickedSubscriptions.send(Empty.create({}), controller)
}
