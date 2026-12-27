// Mock implementation of VSCode API for unit tests
export const env = {
	machineId: "test-machine-id",
	appName: "VS Code",
	remoteName: undefined as string | undefined,
	isTelemetryEnabled: true,
	onDidChangeTelemetryEnabled: (_callback: (enabled: boolean) => void) => {
		// Return a disposable mock
		return {
			dispose: () => {},
		}
	},
}

export const version = "1.103.0"

export const workspace = {
	getConfiguration: (section?: string) => {
		return {
			get: (key: string, defaultValue?: any) => {
				// Return default values for common configuration keys
				if (section === "cline" && key === "telemetrySetting") {
					return "enabled"
				}
				if (section === "telemetry" && key === "telemetryLevel") {
					return "all"
				}
				return defaultValue
			},
		}
	},
}

// Export other commonly used VSCode API mocks as needed
export const window = {
	showErrorMessage: (_message: string) => Promise.resolve(),
	showWarningMessage: (_message: string) => Promise.resolve(),
	showInformationMessage: (_message: string) => Promise.resolve(),
	createTextEditorDecorationType: (_options: any) => ({
		key: "mock-decoration-type",
		dispose: () => {},
	}),
	createOutputChannel: (_name: string) => ({
		appendLine: (message: string) => console.debug(message),
		append: (message: string) => console.debug(message),
		clear: () => {},
		show: () => {},
		hide: () => {},
		dispose: () => {},
	}),
	// Editor tabs (webview panels). Tests stub these to supply their own panel or picked folder.
	createWebviewPanel: (_viewType: string, title: string, _showOptions: any, _options?: any) => ({
		title,
		iconPath: undefined as any,
		active: true,
		visible: true,
		webview: {},
		reveal: () => {},
		dispose: () => {},
	}),
	registerWebviewPanelSerializer: (_viewType: string, _serializer: any) => ({
		dispose: () => {},
	}),
	showOpenDialog: (_options?: any) => Promise.resolve(undefined as any[] | undefined),
}

export const commands = {
	executeCommand: (_command: string, ..._args: any[]) => Promise.resolve(),
	registerCommand: (_command: string, _callback: (...args: any[]) => any) => ({
		dispose: () => {},
	}),
}

export const Uri = {
	file: (path: string) => ({ fsPath: path, toString: () => path }),
	parse: (uri: string) => ({ fsPath: uri, toString: () => uri }),
	joinPath: (base: { fsPath: string }, ...segments: string[]) => {
		const joined = [base.fsPath, ...segments].join("/")
		return { fsPath: joined, toString: () => joined }
	},
}

export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 }

export const ExtensionContextMock = {}
export const StatusBarAlignmentMock = { Left: 1, Right: 2 }
export const ViewColumnMock = { One: 1, Two: 2, Three: 3 }
