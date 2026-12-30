import type { HistoryItem } from "@shared/HistoryItem"

/**
 * Every VS Code window (and the CLI) keeps its own copy of the task history and shares one file.
 * Writing a whole copy erases entries that another window added since the copy was read, so a
 * window works out what it changed itself and applies only that to the current file.
 */

/** Serialized entries by task id, as they were when this process last matched the file. */
export type TaskHistorySnapshot = ReadonlyMap<string, string>

export interface TaskHistoryChanges {
	/** Entries that were added or edited */
	upserts: HistoryItem[]
	/** Ids of entries that were removed */
	deletes: Set<string>
}

/**
 * Entries are serialized because callers edit history items in place, which a snapshot holding
 * the same objects would not notice. If an id occurs twice, the first entry counts, as in lookups.
 */
export function snapshotTaskHistory(items: readonly HistoryItem[]): TaskHistorySnapshot {
	const snapshot = new Map<string, string>()
	for (const item of items) {
		if (!snapshot.has(item.id)) {
			snapshot.set(item.id, JSON.stringify(item))
		}
	}
	return snapshot
}

export function diffTaskHistory(before: TaskHistorySnapshot, current: readonly HistoryItem[]): TaskHistoryChanges {
	const upserts: HistoryItem[] = []
	const seen = new Set<string>()
	for (const item of current) {
		if (seen.has(item.id)) {
			continue
		}
		seen.add(item.id)
		if (before.get(item.id) !== JSON.stringify(item)) {
			upserts.push(item)
		}
	}
	const deletes = new Set([...before.keys()].filter((id) => !seen.has(id)))
	return { upserts, deletes }
}

export function hasTaskHistoryChanges({ upserts, deletes }: TaskHistoryChanges): boolean {
	return upserts.length > 0 || deletes.size > 0
}

/** Returns a new list: edited entries keep their place, and added ones go to the end. */
export function applyTaskHistoryChanges(items: readonly HistoryItem[], { upserts, deletes }: TaskHistoryChanges): HistoryItem[] {
	const result = items.filter((item) => !deletes.has(item.id))
	for (const item of upserts) {
		const index = result.findIndex((existing) => existing.id === item.id)
		if (index === -1) {
			result.push(item)
		} else {
			result[index] = item
		}
	}
	return result
}
