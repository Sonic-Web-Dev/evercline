import { act, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ExtensionStateContextProvider, useExtensionState } from "./ExtensionStateContext"

type StateCallbacks = { onResponse: (response: { stateJson?: string }) => void }

const mocks = vi.hoisted(() => ({
	saveWebviewState: vi.fn(),
	stateCallbacks: undefined as StateCallbacks | undefined,
}))

vi.mock("@/config/platform.config", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/config/platform.config")>()),
	saveWebviewState: (state: unknown) => mocks.saveWebviewState(state),
}))

// The provider opens a dozen streams and makes a few requests when it mounts. Only the state
// stream is under test: its callbacks are captured, every other stream stays silent, and
// requests resolve with an empty result.
vi.mock("@/services/grpc-client", () => {
	const createClient = () =>
		new Proxy(
			{},
			{
				get: (_target, method) => {
					if (method === "subscribeToState") {
						return (_request: unknown, callbacks: StateCallbacks) => {
							mocks.stateCallbacks = callbacks
							return () => undefined
						}
					}
					if (typeof method === "string" && method.startsWith("subscribeTo")) {
						return () => () => undefined
					}
					return () => Promise.resolve({ models: {}, profiles: [] })
				},
			},
		)
	return {
		McpServiceClient: createClient(),
		ModelsServiceClient: createClient(),
		StateServiceClient: createClient(),
		UiServiceClient: createClient(),
	}
})

function ShowMode() {
	const { mode } = useExtensionState()
	return <div data-testid="mode">{mode}</div>
}

// Async so the requests the provider makes when it mounts settle before the test continues
async function renderProvider() {
	await act(async () => {
		render(
			<ExtensionStateContextProvider>
				<ShowMode />
			</ExtensionStateContextProvider>,
		)
	})
}

// A state update as the extension sends it: the whole state as JSON
function sendState(state: Record<string, unknown>) {
	const stateJson = JSON.stringify({
		autoApprovalSettings: { version: 1 },
		welcomeViewCompleted: true,
		clineMessages: [],
		taskHistory: [],
		...state,
	})
	act(() => {
		mocks.stateCallbacks?.onResponse({ stateJson })
	})
}

describe("ExtensionStateContextProvider", () => {
	beforeEach(() => {
		mocks.saveWebviewState.mockReset()
		mocks.stateCallbacks = undefined
	})

	it("saves what an editor tab needs to be restored, on every state update", async () => {
		await renderProvider()
		const first = { version: 1, sessionId: "tab-1", overrides: {} }
		const second = { version: 1, sessionId: "tab-1", taskId: "task-1", overrides: { mode: "plan" } }

		sendState({ mode: "act", isTabSession: true, tabRestoreState: first })
		sendState({ mode: "plan", isTabSession: true, tabRestoreState: second })

		expect(mocks.saveWebviewState.mock.calls).toEqual([[first], [second]])
		expect(screen.getByTestId("mode").textContent).toBe("plan")
	})

	it("saves nothing in a session that is not an editor tab", async () => {
		await renderProvider()

		sendState({ mode: "plan", isTabSession: false })

		expect(mocks.saveWebviewState).not.toHaveBeenCalled()
		// The update itself was applied
		expect(screen.getByTestId("mode").textContent).toBe("plan")
	})
})
