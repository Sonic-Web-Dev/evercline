import { Empty, type EmptyRequest } from "@shared/proto/cline/common"
import { WebviewProvider } from "@/core/webview"
import type { Controller } from "../index"

/**
 * Records the calling session as the one the user used last.
 *
 * The webview sends this when it gains focus. The host reports an editor tab becoming active, but
 * for the sidebar it only reports the view becoming visible: clicking into a sidebar that was
 * already visible, after using a tab, would otherwise leave the tab as "the current session" for
 * commands such as adding a selection to the chat.
 *
 * @param controller The controller of the session whose webview gained focus
 * @param _request Empty request
 * @returns Empty response
 */
export async function onDidFocusWebview(controller: Controller, _request: EmptyRequest): Promise<Empty> {
	// A controller that is not hosted in a webview (CLI, standalone) has no session to mark
	WebviewProvider.getAllInstances()
		.find((instance) => instance.controller === controller)
		?.markActive()
	return Empty.create({})
}
