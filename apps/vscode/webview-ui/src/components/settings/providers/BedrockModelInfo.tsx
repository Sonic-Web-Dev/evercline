import type { ModelInfo } from "@shared/api"
import type { BedrockPricingResponse } from "@shared/proto/cline/models"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { useEffect, useState } from "react"
import { ModelsServiceClient } from "@/services/grpc-client"
import { ModelInfoView } from "../common/ModelInfoView"

interface Props {
	modelId: string
	modelInfo: ModelInfo
	region: string
	globalInference: boolean
	isPopup?: boolean
}

export function BedrockModelInfo({ modelId, modelInfo, region, globalInference, isPopup }: Props) {
	const [result, setResult] = useState<BedrockPricingResponse>()
	const [loading, setLoading] = useState(true)
	const [refresh, setRefresh] = useState(0)
	useEffect(() => {
		let active = true
		setLoading(true)
		ModelsServiceClient.getBedrockPricing({ region, modelId, globalInference, force: refresh > 0 })
			.then((value) => {
				if (active) setResult(value)
			})
			.catch(() => {
				if (active) setResult((previous) => ({ ...previous, failed: true }))
			})
			.finally(() => {
				if (active) setLoading(false)
			})
		return () => {
			active = false
		}
	}, [region, modelId, globalInference, refresh])

	return (
		<>
			<ModelInfoView
				isPopup={isPopup}
				modelInfo={result?.prices ? { ...modelInfo, ...result.prices, tiers: undefined } : modelInfo}
				selectedModelId={modelId}
			/>
			<div className="flex flex-wrap items-center gap-2 mt-2 text-xs text-description">
				<span aria-live="polite">
					{result?.updatedAt
						? `AWS ${globalInference ? "Global" : "Regional"} · Updated ${new Date(result.updatedAt).toLocaleString()}`
						: "Bundled prices"}
					{result?.failed && !loading && " · Refresh failed"}
				</span>
				<VSCodeButton appearance="secondary" disabled={loading} onClick={() => setRefresh((n) => n + 1)}>
					{loading ? "Checking prices…" : "Refresh Pricing"}
				</VSCodeButton>
			</div>
		</>
	)
}
