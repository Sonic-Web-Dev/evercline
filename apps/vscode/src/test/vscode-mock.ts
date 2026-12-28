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
			update: (_key: string, _value: any, _target?: any) => Promise.resolve(),
		}
	},
	openTextDocument: (uri: any) => Promise.resolve({ uri }),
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
	showTextDocument: (_document: any, _options?: any) => Promise.resolve({ revealRange: (_range: any, _type?: any) => {} }),
	tabGroups: {
		all: [] as any[],
		close: (_tab: any) => Promise.resolve(true),
	},
}

export const commands = {
	executeCommand: (_command: string, ..._args: any[]) => Promise.resolve(),
	registerCommand: (_command: string, _callback: (...args: any[]) => any) => ({
		dispose: () => {},
	}),
}

// A parsed URI that can be given a query, as the virtual documents of the diff view are
function parsedUri(
	uri: string,
	query = "",
): { fsPath: string; query: string; toString: () => string; with: (change: any) => any } {
	return {
		fsPath: uri,
		query,
		toString: () => (query ? `${uri}?${query}` : uri),
		with: (change: { query?: string }) => parsedUri(uri, change.query ?? query),
	}
}

export const Uri = {
	file: (path: string) => ({ fsPath: path, toString: () => path }),
	parse: (uri: string) => parsedUri(uri),
	joinPath: (base: { fsPath: string }, ...segments: string[]) => {
		const joined = [base.fsPath, ...segments].join("/")
		return { fsPath: joined, toString: () => joined }
	},
}

export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 }

// Comment API (inline review comments). Tests stub createCommentController or registerCommand to observe them.
export class Position {
	constructor(
		readonly line: number,
		readonly character: number,
	) {}
}

export class Range {
	readonly start: Position
	readonly end: Position

	constructor(start: Position | number, end: Position | number, endLine?: number, endCharacter?: number) {
		if (typeof start === "number" || typeof end === "number") {
			this.start = new Position(start as number, end as number)
			this.end = new Position(endLine ?? 0, endCharacter ?? 0)
		} else {
			this.start = start
			this.end = end
		}
	}
}

export class MarkdownString {
	constructor(public value: string = "") {}
}

export class TabInputText {
	constructor(readonly uri: any) {}
}

export class TabInputTextDiff {
	constructor(
		readonly original: any,
		readonly modified: any,
	) {}
}

export const CommentMode = { Editing: 0, Preview: 1 }
export const CommentThreadCollapsibleState = { Collapsed: 0, Expanded: 1 }
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 }
export const TextEditorRevealType = { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 }

export const comments = {
	createCommentController: (id: string, label: string) => ({
		id,
		label,
		options: undefined as any,
		commentingRangeProvider: undefined as any,
		createCommentThread: (uri: any, range: any, threadComments: any[]) => ({
			uri,
			range,
			comments: threadComments,
			canReply: false,
			collapsibleState: 0,
			dispose: () => {},
		}),
		dispose: () => {},
	}),
}

export const ExtensionContextMock = {}
export const StatusBarAlignmentMock = { Left: 1, Right: 2 }
export const ViewColumnMock = { One: 1, Two: 2, Three: 3 }
