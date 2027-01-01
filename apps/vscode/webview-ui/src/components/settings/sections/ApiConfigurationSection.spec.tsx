import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import ApiConfigurationSection from "./ApiConfigurationSection"

const mocks = vi.hoisted(() => ({
	state: {} as Record<string, unknown>,
	resetSessionModelOverrides: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => mocks.state,
}))

vi.mock("@/services/grpc-client", () => ({
	ModelsServiceClient: {
		resetSessionModelOverrides: (...args: unknown[]) => mocks.resetSessionModelOverrides(...args),
	},
	StateServiceClient: { updateSettings: vi.fn() },
}))

// The provider form is not under test here and pulls in every provider component
vi.mock("../ApiOptions", () => ({
	default: () => <div data-testid="api-options" />,
}))

vi.mock("../../mcp/configuration/McpConfigurationView", () => ({
	TabButton: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}))

vi.mock("../utils/useApiConfigurationHandlers", () => ({
	useApiConfigurationHandlers: () => ({ handleFieldsChange: vi.fn() }),
}))

vi.mock("../utils/providerUtils", () => ({
	syncModeConfigurations: vi.fn(),
}))

function setState(overrides: Record<string, unknown>) {
	mocks.state = {
		planActSeparateModelsSetting: false,
		mode: "act",
		apiConfiguration: {},
		...overrides,
	}
}

describe("ApiConfigurationSection", () => {
	beforeEach(() => {
		mocks.resetSessionModelOverrides.mockReset()
		mocks.resetSessionModelOverrides.mockResolvedValue({})
	})

	it("shows no tab notice in a session that is not an editor tab", () => {
		setState({ isTabSession: false })

		render(<ApiConfigurationSection />)

		expect(screen.getByTestId("api-options")).toBeTruthy()
		expect(screen.queryByTestId("tab-model-notice")).toBeNull()
		expect(screen.queryByTestId("reset-tab-model-button")).toBeNull()
	})

	it("tells a tab that it has its own model settings and asks the extension for the sidebar's model on request", async () => {
		setState({ isTabSession: true })

		render(<ApiConfigurationSection />)

		expect(screen.getByTestId("tab-model-notice").textContent).toContain("This tab has its own model settings")
		expect(screen.getByTestId("reset-tab-model-button").textContent).toContain("Use the sidebar's model")
		expect(mocks.resetSessionModelOverrides).not.toHaveBeenCalled()
		fireEvent.click(screen.getByTestId("reset-tab-model-button"))

		await waitFor(() => expect(mocks.resetSessionModelOverrides).toHaveBeenCalledTimes(1))
	})
})
