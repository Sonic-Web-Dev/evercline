import { EmptyRequest } from "@shared/proto/cline/common"
import { ClineMessage } from "@shared/proto/cline/ui"
import { Logger } from "@/shared/services/Logger"
import { getRequestRegistry, StreamingResponseHandler } from "../grpc-handler"
import { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Keep track of active partial message subscriptions (gRPC streams), grouped by the session that opened them
const activePartialMessageSubscriptions = new SessionSubscriptions<ClineMessage>("partial message")

// Keep track of callback-based subscriptions (for CLI and other non-gRPC consumers)
export type PartialMessageCallback = (message: ClineMessage) => void
const callbackSubscriptions = new Set<PartialMessageCallback>()

/**
 * Subscribe to partial message events
 * @param controller The controller instance
 * @param request The empty request
 * @param responseStream The streaming response handler
 * @param requestId The ID of the request (passed by the gRPC handler)
 */
export async function subscribeToPartialMessage(
	controller: Controller,
	_request: EmptyRequest,
	responseStream: StreamingResponseHandler<ClineMessage>,
	requestId?: string,
): Promise<void> {
	// Add this subscription to the active subscriptions; cleanup runs when the connection is closed
	const cleanup = activePartialMessageSubscriptions.add(controller, responseStream)

	// Register the cleanup function with the request registry if we have a requestId
	if (requestId) {
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "partial_message_subscription" }, responseStream)
	}
}

/**
 * Register a callback to receive partial message events (for CLI and non-gRPC consumers)
 * @param callback The callback function to receive messages
 * @returns A function to unsubscribe
 */
export function registerPartialMessageCallback(callback: PartialMessageCallback): () => void {
	callbackSubscriptions.add(callback)
	return () => {
		callbackSubscriptions.delete(callback)
	}
}

/**
 * Remove every partial message subscription held by a controller (called when its session is disposed)
 */
export function removePartialMessageSubscriptions(controller: Controller): void {
	activePartialMessageSubscriptions.removeController(controller)
}

/**
 * Send a partial message event to a session's subscribers
 * @param partialMessage The ClineMessage to send
 * @param controller The session whose webview should receive the message; omit to send to every session
 */
export async function sendPartialMessageEvent(partialMessage: ClineMessage, controller?: Controller): Promise<void> {
	// Send to gRPC stream subscribers
	const streamPromise = activePartialMessageSubscriptions.send(partialMessage, controller)

	// Send to callback subscribers (synchronous)
	for (const callback of callbackSubscriptions) {
		try {
			callback(partialMessage)
		} catch (error) {
			Logger.error("Error in partial message callback:", error)
		}
	}

	await streamPromise
}
