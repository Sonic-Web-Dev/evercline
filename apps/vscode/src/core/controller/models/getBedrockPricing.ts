import type { BedrockPricingRequest, BedrockPricingResponse } from "@shared/proto/cline/models"
import { priceKey } from "@/services/pricing/bedrock"
import type { Controller } from ".."

export async function getBedrockPricing(controller: Controller, request: BedrockPricingRequest): Promise<BedrockPricingResponse> {
	const key = priceKey(request.modelId, request.globalInference)
	if (!key) return { failed: false }
	return controller.stateManager.bedrockPricing.refresh(request.region, key, request.force)
}
