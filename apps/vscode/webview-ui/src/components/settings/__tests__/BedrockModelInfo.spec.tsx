import { bedrockModels } from "@shared/api"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { ModelsServiceClient } from "@/services/grpc-client"
import { BedrockModelInfo } from "../providers/BedrockModelInfo"

vi.mock("@/services/grpc-client", () => ({ ModelsServiceClient: { getBedrockPricing: vi.fn() } }))
vi.mock("../common/ModelInfoView", () => ({
	ModelInfoView: ({ modelInfo }: { modelInfo: { outputPrice: number } }) => <span>{modelInfo.outputPrice}</span>,
}))
vi.mock("@vscode/webview-ui-toolkit/react", () => ({ VSCodeButton: "button" }))

describe("Bedrock model prices", () => {
	it("shows the scope and timestamp and keeps the previous price after a failed manual refresh", async () => {
		const getPrices = vi.mocked(ModelsServiceClient.getBedrockPricing)
		getPrices
			.mockResolvedValueOnce({
				prices: { inputPrice: 3, outputPrice: 17, cacheReadsPrice: 0.1, cacheWritesPrice: 4 },
				updatedAt: 100000,
				failed: false,
			})
			.mockRejectedValueOnce(new Error("offline"))
		const modelId = "anthropic.claude-opus-5-6"
		render(<BedrockModelInfo globalInference modelId={modelId} modelInfo={bedrockModels[modelId]} region="us-east-1" />)
		expect(await screen.findByText(/AWS Global · Updated/)).toBeInTheDocument()
		expect(getPrices).toHaveBeenCalledWith({ modelId, region: "us-east-1", globalInference: true, force: false })
		fireEvent.click(screen.getByText("Refresh Pricing"))
		await waitFor(() => expect(screen.getByText(/Refresh failed/)).toBeInTheDocument())
		expect(getPrices).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }))
		expect(screen.getByText("17")).toBeInTheDocument()
	})
})
