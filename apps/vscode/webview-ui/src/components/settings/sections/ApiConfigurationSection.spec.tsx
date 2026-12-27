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
		setState({ isTabSession: false, sessionModelOverrideKeys: [] })

		render(<ApiConfigurationSection />)

		expect(screen.getByTestId("api-options")).toBeTruthy()
		expect(screen.queryByTestId("tab-model-notice")).toBeNull()
		expect(screen.queryByTestId("reset-tab-model-button")).toBeNull()
	})

	it("tells a tab that follows the default model so, without offering a reset", () => {
		setState({ isTabSession: true, sessionModelOverrideKeys: [] })

		render(<ApiConfigurationSection />)

		expect(screen.getByTestId("tab-model-notice").textContent).toContain("This tab follows the default model")
		expect(screen.queryByTestId("reset-tab-model-button")).toBeNull()
	})

	it("offers a reset in a tab with its own model settings and asks the extension to drop them", async () => {
		setState({ isTabSession: true, sessionModelOverrideKeys: ["actModeApiProvider"] })

		render(<ApiConfigurationSection />)

		expect(screen.getByTestId("tab-model-notice").textContent).toContain("This tab uses its own model settings")
		fireEvent.click(screen.getByTestId("reset-tab-model-button"))

		await waitFor(() => expect(mocks.resetSessionModelOverrides).toHaveBeenCalledTimes(1))
	})
})
