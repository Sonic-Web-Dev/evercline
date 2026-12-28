import { EmptyRequest } from "@shared/proto/cline/common"
import { useEffect } from "react"
import { UiServiceClient } from "../services/grpc-client"

/**
 * Tells the extension whenever the user focuses this webview (clicks or tabs into it).
 *
 * Several sessions can be open at once: the sidebar and any number of editor tabs. Commands that act
 * on "the current session" go to the one the user used last. The editor reports an editor tab
 * becoming active, but it does not report a click into a sidebar that was already visible, so the
 * webview reports its own focus.
 */
export function useReportWebviewFocus(): void {
	useEffect(() => {
		const reportFocus = () => {
			UiServiceClient.onDidFocusWebview(EmptyRequest.create({})).catch((error) => {
				console.error("Failed to report webview focus:", error)
			})
		}
		window.addEventListener("focus", reportFocus)
		return () => {
			window.removeEventListener("focus", reportFocus)
		}
	}, [])
}
