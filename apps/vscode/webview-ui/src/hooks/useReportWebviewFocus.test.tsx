import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UiServiceClient } from "@/services/grpc-client"
import { useReportWebviewFocus } from "./useReportWebviewFocus"

vi.mock("@/services/grpc-client", () => ({
	UiServiceClient: { onDidFocusWebview: vi.fn() },
}))

beforeEach(() => {
	vi.clearAllMocks()
	vi.mocked(UiServiceClient.onDidFocusWebview).mockResolvedValue({})
})

describe("useReportWebviewFocus", () => {
	it("tells the extension each time the webview gains focus, and not before", () => {
		renderHook(() => useReportWebviewFocus())
		expect(UiServiceClient.onDidFocusWebview).not.toHaveBeenCalled()

		window.dispatchEvent(new Event("focus"))
		window.dispatchEvent(new Event("focus"))

		expect(UiServiceClient.onDidFocusWebview).toHaveBeenCalledTimes(2)
	})

	it("stops reporting once the webview's content is unmounted", () => {
		const { unmount } = renderHook(() => useReportWebviewFocus())

		unmount()
		window.dispatchEvent(new Event("focus"))

		expect(UiServiceClient.onDidFocusWebview).not.toHaveBeenCalled()
	})

	it("keeps reporting after a report failed", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined)
		vi.mocked(UiServiceClient.onDidFocusWebview).mockRejectedValueOnce(new Error("not connected"))
		renderHook(() => useReportWebviewFocus())

		window.dispatchEvent(new Event("focus"))
		await Promise.resolve()
		await Promise.resolve()
		window.dispatchEvent(new Event("focus"))

		expect(UiServiceClient.onDidFocusWebview).toHaveBeenCalledTimes(2)
		expect(logged).toHaveBeenCalledTimes(1)
		logged.mockRestore()
	})
})
