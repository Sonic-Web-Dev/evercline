import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"

const DAY = 24 * 60 * 60 * 1000
const RETRY = 15 * 60 * 1000
export const price = z.number().finite().positive()
export const rates = z.object({ inputPrice: price, outputPrice: price, cacheWritesPrice: price, cacheReadsPrice: price })
export type Rates = z.infer<typeof rates>
const snapshot = z.object({
	region: z.string(),
	updatedAt: z.number().int().positive(),
	models: z.record(rates).refine((models) => Object.keys(models).length > 0),
})
type Snapshot = z.infer<typeof snapshot>

type Entry = { data?: Snapshot; pending?: Promise<void>; retryAt?: number }

export abstract class DailyPricingCache {
	private readonly entries = new Map<string, Entry>()
	constructor(
		private readonly dataDir: string,
		private readonly provider: string,
	) {}

	protected abstract supports(region: string): boolean
	protected abstract download(region: string): Promise<Record<string, Rates>>

	// Synchronous cost calculations use the last available snapshot and never wait on I/O.
	lookup(region: string, key: string) {
		return this.start(region, false)?.data?.models[key]
	}

	async refresh(region: string, key: string, force: boolean) {
		const entry = this.start(region, force)
		await entry?.pending
		const prices = entry?.data?.models[key]
		return { prices, updatedAt: prices ? entry?.data?.updatedAt : undefined, failed: !!entry?.retryAt || !entry }
	}

	private start(region: string, force: boolean) {
		if (!this.supports(region) || !/^[a-z0-9-]+$/.test(region)) return
		const entry: Entry = this.entries.get(region) ?? {}
		this.entries.set(region, entry)
		if (
			!entry.pending &&
			(force || (Date.now() >= (entry.retryAt ?? 0) && (!entry.data || Date.now() - entry.data.updatedAt >= DAY)))
		) {
			entry.pending = this.load(region, entry, force)
				.then(
					() => {
						entry.retryAt = undefined
					},
					() => {
						entry.retryAt = Date.now() + RETRY
					},
				)
				.finally(() => {
					entry.pending = undefined
				})
		}
		return entry
	}

	private async load(region: string, entry: Entry, force: boolean) {
		const dir = path.join(this.dataDir, "cache", "pricing")
		const file = path.join(dir, this.provider + "-" + region + ".json")
		try {
			const disk = snapshot.parse(JSON.parse(await fs.readFile(file, "utf8")))
			if (disk.region === region && disk.updatedAt <= Date.now() && disk.updatedAt > (entry.data?.updatedAt ?? 0)) {
				entry.data = disk
			}
		} catch {
			/* Missing or corrupt disk cache. Keep any in-memory prices. */
		}
		if (!force && entry.data && Date.now() - entry.data.updatedAt < DAY) return
		const models = await this.download(region)
		if (entry.data && Object.keys(entry.data.models).some((k) => !models[k])) throw new Error("Incomplete pricing snapshot")
		entry.data = snapshot.parse({ region, updatedAt: Date.now(), models })
		await fs.mkdir(dir, { recursive: true, mode: 0o700 })
		const temp = file + "." + randomUUID() + ".tmp"
		try {
			await fs.writeFile(temp, JSON.stringify(entry.data), { mode: 0o600, flag: "wx" })
			await fs.rename(temp, file)
		} finally {
			await fs.rm(temp, { force: true })
		}
	}
}
