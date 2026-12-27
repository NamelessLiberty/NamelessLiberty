import { normalizeAppId, normalizeBaseUrl } from "./network.ts"
import type { PodInstanceRecord, PublicAppInfo } from "./types.ts"

interface PodState {
    record: PodInstanceRecord
    expiresAt: number
    consecutiveFailures: number
    quarantinedUntil: number
}

const BASE_QUARANTINE_MS = 2_000
const MAX_QUARANTINE_MS = 15_000

export interface PeerRegistryOptions {
    selfAppId: string
    selfInstanceId: string
    instanceTtlMs: number
    onAppJoined?: (appId: string, record: PodInstanceRecord) => void
}

export class PeerRegistry {
    private readonly podsByApp = new Map<string, Map<string, PodState>>()
    private readonly rrCursor = new Map<string, number>()
    private readonly selfAppId: string
    private readonly selfInstanceId: string
    private readonly instanceTtlMs: number
    private readonly onAppJoined?: (appId: string, record: PodInstanceRecord) => void
    private selfRecord: PodInstanceRecord | null = null

    constructor(options: PeerRegistryOptions) {
        this.selfAppId = normalizeAppId(options.selfAppId)
        this.selfInstanceId = options.selfInstanceId
        this.instanceTtlMs = options.instanceTtlMs
        this.onAppJoined = options.onAppJoined
    }

    setSelf(record: PodInstanceRecord): void {
        this.selfRecord = record
        this.upsert(record, Date.now())
    }

    getSelf(): PodInstanceRecord | null {
        return this.selfRecord
    }

    /**
     * Inserts or updates a pod record using monotonic `seq` + `lastSeenAt` merge semantics.
     * Returns `true` if the local registry state changed.
     */
    upsert(record: PodInstanceRecord, now = Date.now()): boolean {
        if (!record || !record.appId || !record.instanceId || !record.internalUrl) return false
        const appId = normalizeAppId(record.appId)
        const internalUrl = normalizeBaseUrl(record.internalUrl)
        if (!appId || !internalUrl) return false

        const normalized: PodInstanceRecord = {
            ...record,
            appId,
            internalUrl,
            metadata: {
                ...record.metadata,
                id: appId,
            },
        }

        let appMap = this.podsByApp.get(appId)
        const hadApp = appMap !== undefined && appMap.size > 0
        if (!appMap) {
            appMap = new Map()
            this.podsByApp.set(appId, appMap)
        }

        const existing = appMap.get(normalized.instanceId)
        if (existing) {
            if (normalized.seq < existing.record.seq) {
                return false
            }
            if (normalized.seq === existing.record.seq) {
                const incomingTs = Date.parse(normalized.lastSeenAt)
                const existingTs = Date.parse(existing.record.lastSeenAt)
                if (!(incomingTs > existingTs)) {
                    return false
                }
            }
            existing.record = normalized
            existing.expiresAt = now + this.instanceTtlMs
            return true
        }

        // Replace any older instance that shares the exact same (appId, internalUrl)
        // (e.g. a restarted container with a new random instanceId on the same static IP/port).
        const incomingStartedAt = Date.parse(normalized.startedAt)
        for (const [otherId, otherState] of appMap) {
            if (otherId === normalized.instanceId) continue
            if (otherState.record.internalUrl !== internalUrl) continue
            const otherStartedAt = Date.parse(otherState.record.startedAt)
            if (
                Number.isFinite(incomingStartedAt) &&
                Number.isFinite(otherStartedAt) &&
                otherStartedAt > incomingStartedAt
            ) {
                // Incoming record is from an older dead instance reusing this URL — ignore it.
                return false
            }
            appMap.delete(otherId)
        }

        appMap.set(normalized.instanceId, {
            record: normalized,
            expiresAt: now + this.instanceTtlMs,
            consecutiveFailures: 0,
            quarantinedUntil: 0,
        })

        if (!hadApp && appId !== this.selfAppId) {
            this.onAppJoined?.(appId, normalized)
        }
        return true
    }

    remove(appIdRaw: string, instanceId: string): boolean {
        const appId = normalizeAppId(appIdRaw)
        if (appId === this.selfAppId && instanceId === this.selfInstanceId) {
            return false
        }
        const appMap = this.podsByApp.get(appId)
        if (!appMap) return false
        const deleted = appMap.delete(instanceId)
        if (appMap.size === 0) {
            this.podsByApp.delete(appId)
            this.rrCursor.delete(appId)
        }
        return deleted
    }

    sweepExpired(now = Date.now()): number {
        let removed = 0
        for (const [appId, appMap] of this.podsByApp) {
            for (const [instanceId, state] of appMap) {
                if (appId === this.selfAppId && instanceId === this.selfInstanceId) continue
                if (state.expiresAt <= now) {
                    appMap.delete(instanceId)
                    removed++
                }
            }
            if (appMap.size === 0) {
                this.podsByApp.delete(appId)
                this.rrCursor.delete(appId)
            }
        }
        return removed
    }

    hasAvailablePod(appIdRaw: string, now = Date.now()): boolean {
        const appId = normalizeAppId(appIdRaw)
        const appMap = this.podsByApp.get(appId)
        if (!appMap || appMap.size === 0) return false
        for (const [instanceId, state] of appMap) {
            if (appId === this.selfAppId && instanceId === this.selfInstanceId) return true
            if (state.expiresAt > now) return true
        }
        return false
    }

    /**
     * Selects a pod for `appId` using client-side Round-Robin across healthy pods.
     * Excludes the local pod when `excludeSelf` is true (default for remote routing).
     */
    selectPod(
        appIdRaw: string,
        options?: { excludeInstanceIds?: ReadonlySet<string>; excludeSelf?: boolean },
    ): PodInstanceRecord | null {
        const now = Date.now()
        const appId = normalizeAppId(appIdRaw)
        const appMap = this.podsByApp.get(appId)
        if (!appMap || appMap.size === 0) return null

        const excludeSelf = options?.excludeSelf ?? appId !== this.selfAppId
        const excluded = options?.excludeInstanceIds

        const healthy: PodState[] = []
        const quarantined: PodState[] = []

        for (const [instanceId, state] of appMap) {
            if (excludeSelf && appId === this.selfAppId && instanceId === this.selfInstanceId) {
                continue
            }
            if (excluded?.has(instanceId)) continue
            if (!(appId === this.selfAppId && instanceId === this.selfInstanceId) && state.expiresAt <= now) {
                continue
            }
            if (state.quarantinedUntil > now) {
                quarantined.push(state)
            } else {
                healthy.push(state)
            }
        }

        if (healthy.length > 0) {
            const idx = (this.rrCursor.get(appId) ?? 0) % healthy.length
            this.rrCursor.set(appId, idx + 1)
            return healthy[idx]?.record ?? null
        }

        if (quarantined.length > 0) {
            quarantined.sort((a, b) => a.quarantinedUntil - b.quarantinedUntil)
            return quarantined[0]?.record ?? null
        }

        return null
    }

    markPodSuccess(appIdRaw: string, instanceId: string): void {
        const appMap = this.podsByApp.get(normalizeAppId(appIdRaw))
        const state = appMap?.get(instanceId)
        if (!state) return
        state.consecutiveFailures = 0
        state.quarantinedUntil = 0
    }

    markPodFailure(appIdRaw: string, instanceId: string, now = Date.now()): void {
        const appMap = this.podsByApp.get(normalizeAppId(appIdRaw))
        const state = appMap?.get(instanceId)
        if (!state) return
        state.consecutiveFailures++
        const backoff = Math.min(
            MAX_QUARANTINE_MS,
            BASE_QUARANTINE_MS * 2 ** (state.consecutiveFailures - 1),
        )
        state.quarantinedUntil = now + backoff
    }

    /** Returns all non-expired pods for `appId`, or all peer pods when `target === "*"`. */
    getPods(target: string, options?: { includeSelf?: boolean }): PodInstanceRecord[] {
        const now = Date.now()
        const includeSelf = options?.includeSelf ?? false
        const out: PodInstanceRecord[] = []

        const pushFrom = (appId: string, appMap: Map<string, PodState>) => {
            for (const [instanceId, state] of appMap) {
                const isSelf = appId === this.selfAppId && instanceId === this.selfInstanceId
                if (isSelf && !includeSelf) continue
                if (!isSelf && state.expiresAt <= now) continue
                out.push(state.record)
            }
        }

        if (target === "*") {
            for (const [appId, appMap] of this.podsByApp) {
                pushFrom(appId, appMap)
            }
            return out
        }

        const appId = normalizeAppId(target)
        const appMap = this.podsByApp.get(appId)
        if (appMap) pushFrom(appId, appMap)
        return out
    }

    getAllActiveRecords(): PodInstanceRecord[] {
        return this.getPods("*", { includeSelf: true })
    }

    /** Returns deduplicated, sanitized public metadata sorted by app name (never leaks internal pod URLs). */
    listPublicApps(): PublicAppInfo[] {
        const now = Date.now()
        const apps: PublicAppInfo[] = []

        for (const [appId, appMap] of this.podsByApp) {
            let newest: PodInstanceRecord | null = null
            for (const [instanceId, state] of appMap) {
                const isSelf = appId === this.selfAppId && instanceId === this.selfInstanceId
                if (!isSelf && state.expiresAt <= now) continue
                if (!newest || Date.parse(state.record.lastSeenAt) > Date.parse(newest.lastSeenAt)) {
                    newest = state.record
                }
            }
            if (newest) {
                apps.push({
                    ...newest.metadata,
                    id: appId,
                    lastSeenAt: newest.lastSeenAt,
                })
            }
        }

        return apps.sort((a, b) => a.name.localeCompare(b.name))
    }

    getPublicApp(appIdRaw: string): PublicAppInfo | null {
        const appId = normalizeAppId(appIdRaw)
        return this.listPublicApps().find((a) => a.id === appId) ?? null
    }

    getRemotePeerCount(): number {
        return this.getPods("*", { includeSelf: false }).length
    }
}
