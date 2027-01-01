import { EmptyRequest } from "@shared/proto/cline/common"
import { ShowWebviewEvent } from "@shared/proto/cline/ui"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import type { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active show webview subscriptions, grouped by the session that opened them
const showWebviewSubscriptions = new SessionSubscriptions<ShowWebviewEvent>("show webview")

/**
 * Subscribe to show webview events
 * @param controller The controller instance
 * @param request The show webview request containing preserveEditorFocus flag
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request
 */
export async function subscribeToShowWebview(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<ShowWebviewEvent>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = showWebviewSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "show_webview_subscription" }, responseStream)
	}
}

/**
 * Remove every show webview subscription held by a controller (called when its session is disposed)
 */
export function removeShowWebviewSubscriptions(controller: Controller): void {
	showWebviewSubscriptions.removeController(controller)
}

/**
 * Send a show webview event to a session's subscribers
 * @param preserveEditorFocus When true, the webview should not steal focus from the editor
 * @param controller The session whose webview is being shown; omit to send to every session
 */
export async function sendShowWebviewEvent(preserveEditorFocus: boolean = false, controller?: Controller): Promise<void> {
	await showWebviewSubscriptions.send(ShowWebviewEvent.create({ preserveEditorFocus }), controller)
}
