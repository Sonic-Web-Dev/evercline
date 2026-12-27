import { EmptyRequest } from "@shared/proto/cline/common"
import { UpdateSettingsRequest } from "@shared/proto/cline/state"
import { Mode } from "@shared/storage/types"
import { VSCodeButton, VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { ModelsServiceClient, StateServiceClient } from "@/services/grpc-client"
import { TabButton } from "../../mcp/configuration/McpConfigurationView"
import ApiOptions from "../ApiOptions"
import Section from "../Section"
import { syncModeConfigurations } from "../utils/providerUtils"
import { useApiConfigurationHandlers } from "../utils/useApiConfigurationHandlers"

interface ApiConfigurationSectionProps {
	renderSectionHeader?: (tabId: string) => JSX.Element | null
	initialModelTab?: "recommended" | "free"
}

const ApiConfigurationSection = ({ renderSectionHeader, initialModelTab }: ApiConfigurationSectionProps) => {
	const { planActSeparateModelsSetting, mode, apiConfiguration, isTabSession, sessionModelOverrideKeys } = useExtensionState()
	const [currentTab, setCurrentTab] = useState<Mode>(mode)
	const [isResettingModel, setIsResettingModel] = useState(false)
	const { handleFieldsChange } = useApiConfigurationHandlers()
	const hasTabModelOverride = (sessionModelOverrideKeys?.length ?? 0) > 0

	const handleResetTabModel = async () => {
		setIsResettingModel(true)
		try {
			await ModelsServiceClient.resetSessionModelOverrides(EmptyRequest.create({}))
		} catch (error) {
			console.error("Failed to reset this tab's model:", error)
		} finally {
			setIsResettingModel(false)
		}
	}

	return (
		<div>
			{renderSectionHeader?.("api-config")}
			<Section>
				{/* An editor tab keeps its own model selection; say so and offer a way back to the default */}
				{isTabSession && (
					<div
						className="mb-4 p-2 rounded-sm border border-solid border-(--vscode-panel-border) text-xs"
						data-testid="tab-model-notice">
						{hasTabModelOverride ? (
							<>
								<p className="m-0 mb-2">
									This tab uses its own model settings. Other tabs and the sidebar are not affected.
								</p>
								<VSCodeButton
									appearance="secondary"
									data-testid="reset-tab-model-button"
									disabled={isResettingModel}
									onClick={handleResetTabModel}>
									Reset to default
								</VSCodeButton>
							</>
						) : (
							<p className="m-0 text-(--vscode-descriptionForeground)">
								This tab follows the default model. Model changes made here apply to this tab only.
							</p>
						)}
					</div>
				)}
				{/* Tabs container */}
				{planActSeparateModelsSetting ? (
					<div className="rounded-md mb-5">
						<div className="flex gap-px mb-[10px] -mt-2 border-0 border-b border-solid border-(--vscode-panel-border)">
							<TabButton
								disabled={currentTab === "plan"}
								isActive={currentTab === "plan"}
								onClick={() => setCurrentTab("plan")}
								style={{
									opacity: 1,
									cursor: "pointer",
								}}>
								Plan Mode
							</TabButton>
							<TabButton
								disabled={currentTab === "act"}
								isActive={currentTab === "act"}
								onClick={() => setCurrentTab("act")}
								style={{
									opacity: 1,
									cursor: "pointer",
								}}>
								Act Mode
							</TabButton>
						</div>

						{/* Content container */}
						<div className="-mb-3">
							<ApiOptions currentMode={currentTab} initialModelTab={initialModelTab} showModelOptions={true} />
						</div>
					</div>
				) : (
					<ApiOptions currentMode={mode} initialModelTab={initialModelTab} showModelOptions={true} />
				)}

				<div className="mb-[5px]">
					<VSCodeCheckbox
						checked={planActSeparateModelsSetting}
						className="mb-[5px]"
						onChange={async (e: any) => {
							const checked = e.target.checked === true
							try {
								// If unchecking the toggle, wait a bit for state to update, then sync configurations
								if (!checked) {
									await syncModeConfigurations(apiConfiguration, currentTab, handleFieldsChange)
								}
								await StateServiceClient.updateSettings(
									UpdateSettingsRequest.create({
										planActSeparateModelsSetting: checked,
									}),
								)
							} catch (error) {
								console.error("Failed to update separate models setting:", error)
							}
						}}>
						Use different models for Plan and Act modes
					</VSCodeCheckbox>
					<p className="text-xs mt-[5px] text-(--vscode-descriptionForeground)">
						Switching between Plan and Act mode will persist the API and model used in the previous mode. This may be
						helpful e.g. when using a strong reasoning model to architect a plan for a cheaper coding model to act on.
					</p>
				</div>
			</Section>
		</div>
	)
}

export default ApiConfigurationSection
