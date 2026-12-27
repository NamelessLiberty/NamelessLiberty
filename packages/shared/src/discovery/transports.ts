import { promises as dns } from "node:dns"
import type { Logger } from "@logtape/logtape"
import type { RedisClient } from "bun"
import { applySignedPeerHeaders, signUdpPacket, verifyUdpPacket } from "./auth.ts"
import { normalizeBaseUrl, validatePeerBaseUrl } from "./network.ts"
import type { PeerRegistry } from "./registry.ts"
import type {
    DiscoveryEventEnvelope,
    DiscoveryEventHandler,
    DiscoveryGossipPayload,
    PodInstanceRecord,
} from "./types.ts"

export const DISCOVERY_GOSSIP_PATH = "/_discovery/gossip"
export const DISCOVERY_EVENTS_PATH = "/_discovery/events"
export const DISCOVERY_STATE_PATH = "/_discovery/state"

const EVENT_DEDUPE_TTL_MS = 60_000
const MAX_EVENT_DEDUPE_SIZE = 20_000
const GOSSIP_TIMEOUT_MS = 2_000
const DEV_PROBE_TIMEOUT_MS = 250
const LEAVE_TIMEOUT_MS = 500
const REDIS_RETRY_COOLDOWN_MS = 10_000

export interface DiscoveryTransportOptions {
    selfAppId: string
    selfInstanceId: string
    selfPort: number
    secret: string
    registry: PeerRegistry
    redis?: RedisClient | null
    redisPrefix: string
    dnsService?: string
    seeds: readonly string[]
    devPortRange?: readonly [number, number] | false
    udpPort?: number | false
    heartbeatIntervalMs: number
    instanceTtlMs: number
    gossipFanout: number
    logger?: Logger
    buildSelfRecord: (seq: number) => PodInstanceRecord
}

export class DiscoveryTransport {
    private readonly options: DiscoveryTransportOptions
    private readonly eventHandlers = new Map<string, Set<DiscoveryEventHandler>>()
    private readonly seenEvents = new Map<string, number>()

    private seq = 0
    private started = false
    private stopping = false
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null
    private redisSub: RedisClient | null = null
    private redisHealthy = false
    private redisDownLogged = false
    private redisNextRetryAt = 0
    private udpSocket: { send(data: string, port: number, address: string): unknown; close(): void } | null = null
    private discoveryInFlight: Promise<void> | null = null

    private readonly presenceChannel: string
    private readonly eventsChannel: string
    private readonly podKey: string

    constructor(options: DiscoveryTransportOptions) {
        this.options = options
        this.presenceChannel = `${options.redisPrefix}:presence`
        this.eventsChannel = `${options.redisPrefix}:events`
        this.podKey = `${options.redisPrefix}:pod:${options.selfAppId}:${options.selfInstanceId}`
    }

    async start(): Promise<boolean> {
        if (this.started || this.stopping) return false
        this.started = true

        const selfRecord = this.nextSelfRecord()
        this.options.registry.setSelf(selfRecord)

        // Start best-effort transports without blocking server boot
        await Promise.allSettled([
            this.initUdpBeacon(),
            this.tryRedisStart(selfRecord),
        ])

        if (this.stopping) {
            this.disposeSync()
            return false
        }

        void this.runBootstrapDiscovery()

        this.heartbeatTimer = setInterval(() => {
            void this.tick()
        }, this.options.heartbeatIntervalMs)
        return true
    }

    /** Synchronously tears down local timers/sockets (safe during `bun --hot` reload). */
    disposeSync(): void {
        this.stopping = true
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer)
            this.heartbeatTimer = null
        }
        try {
            this.udpSocket?.close()
        } catch {
            // Ignore close errors
        }
        this.udpSocket = null
        try {
            this.redisSub?.close()
        } catch {
            // Ignore close errors
        }
        this.redisSub = null
        this.redisHealthy = false
    }

    async stop(): Promise<void> {
        const alreadyStopping = this.stopping
        this.disposeSync()
        if (!this.started || alreadyStopping) return

        const leaveSeq = ++this.seq
        const leavePayload: DiscoveryGossipPayload = {
            sender: this.options.buildSelfRecord(leaveSeq),
            pods: [],
            leave: {
                appId: this.options.selfAppId,
                instanceId: this.options.selfInstanceId,
                seq: leaveSeq,
            },
        }

        const tasks: Promise<unknown>[] = []

        if (this.options.redis) {
            tasks.push(
                this.options.redis.del(this.podKey).catch(() => {}),
                this.options.redis
                    .publish(this.presenceChannel, JSON.stringify({ type: "leave", ...leavePayload.leave }))
                    .catch(() => {}),
            )
        }

        const peers = this.options.registry.getPods("*", { includeSelf: false })
        const sample = this.pickRandom(peers, this.options.gossipFanout * 2)
        for (const peer of sample) {
            tasks.push(this.sendGossipToUrl(peer.internalUrl, leavePayload, LEAVE_TIMEOUT_MS))
        }

        await Promise.allSettled(tasks)
    }

    nextSelfRecord(): PodInstanceRecord {
        this.seq++
        const record = this.options.buildSelfRecord(this.seq)
        this.options.registry.setSelf(record)
        return record
    }

    handleIncomingGossip(payload: DiscoveryGossipPayload): DiscoveryGossipPayload {
        const leave = payload.leave
        if (leave) {
            this.options.registry.remove(leave.appId, leave.instanceId)
        }
        if (
            payload.sender &&
            !(
                leave &&
                payload.sender.appId.toLowerCase() === leave.appId.toLowerCase() &&
                payload.sender.instanceId === leave.instanceId
            )
        ) {
            this.options.registry.upsert(payload.sender)
        }
        if (Array.isArray(payload.pods)) {
            for (const pod of payload.pods) {
                if (
                    leave &&
                    pod.appId.toLowerCase() === leave.appId.toLowerCase() &&
                    pod.instanceId === leave.instanceId
                ) {
                    continue
                }
                this.options.registry.upsert(pod)
            }
        }
        return {
            sender: this.options.registry.getSelf() ?? this.nextSelfRecord(),
            pods: this.options.registry.getAllActiveRecords(),
        }
    }

    onEvent<T = unknown>(topic: string, handler: DiscoveryEventHandler<T>): () => void {
        let set = this.eventHandlers.get(topic)
        if (!set) {
            set = new Set()
            this.eventHandlers.set(topic, set)
        }
        const wrapped = handler as DiscoveryEventHandler
        set.add(wrapped)
        return () => {
            set?.delete(wrapped)
            if (set?.size === 0) {
                this.eventHandlers.delete(topic)
            }
        }
    }

    async dispatchIncomingEvent(envelope: DiscoveryEventEnvelope): Promise<boolean> {
        if (!envelope || !envelope.eventId || !envelope.topic) return false
        if (
            envelope.targetApp &&
            envelope.targetApp.toLowerCase() !== this.options.selfAppId
        ) {
            return false
        }
        if (!this.markEventSeen(envelope.eventId)) {
            return false
        }

        const directHandlers = this.eventHandlers.get(envelope.topic)
        const wildcardHandlers = this.eventHandlers.get("*")
        const handlers = [
            ...(directHandlers ? [...directHandlers] : []),
            ...(wildcardHandlers ? [...wildcardHandlers] : []),
        ]
        if (handlers.length === 0) return true

        await Promise.allSettled(
            handlers.map(async (fn) => {
                try {
                    await fn(envelope.payload, envelope)
                } catch (err) {
                    this.options.logger?.error(
                        "Discovery event handler error on topic {topic}: {error}",
                        { topic: envelope.topic, error: err },
                    )
                }
            }),
        )
        return true
    }

    async emitEvent<T = unknown>(
        topic: string,
        payload: T,
        opts?: { targetApp?: string },
    ): Promise<void> {
        const targetApp = opts?.targetApp?.trim().toLowerCase()
        const envelope: DiscoveryEventEnvelope<T> = {
            eventId: crypto.randomUUID(),
            topic,
            sourceApp: this.options.selfAppId,
            sourceInstance: this.options.selfInstanceId,
            ...(targetApp ? { targetApp } : {}),
            timestamp: new Date().toISOString(),
            payload,
        }

        const deliverLocally = !targetApp || targetApp === this.options.selfAppId
        if (deliverLocally) {
            await this.dispatchIncomingEvent(envelope)
        }

        // Try Redis Pub/Sub first when available
        let deliveredViaRedis = false
        if (this.options.redis && this.redisHealthy) {
            try {
                const count = await this.options.redis.publish(
                    this.eventsChannel,
                    JSON.stringify(envelope),
                )
                if (typeof count === "number" && count > 0) {
                    deliveredViaRedis = true
                }
            } catch (err) {
                this.markRedisDown(err)
            }
        }

        if (!deliveredViaRedis) {
            const peers = this.options.registry.getPods(targetApp ?? "*", { includeSelf: false })
            await Promise.allSettled(
                peers.map((peer) => this.sendEventToUrl(peer.internalUrl, envelope)),
            )
        }
    }

    /** Triggers one deduplicated discovery sweep across Redis, DNS/seeds, dev ports, and peers. */
    ensurePeerDiscovery(): Promise<void> {
        if (this.discoveryInFlight) return this.discoveryInFlight
        const task = this.runBootstrapDiscovery().finally(() => {
            this.discoveryInFlight = null
        })
        this.discoveryInFlight = task
        return task
    }

    private async tick(): Promise<void> {
        if (this.stopping) return
        const selfRecord = this.nextSelfRecord()
        this.options.registry.sweepExpired()

        const tasks: Promise<unknown>[] = []

        if (this.options.redis) {
            tasks.push(this.tryRedisBeat(selfRecord))
        }

        const peers = this.options.registry.getPods("*", { includeSelf: false })
        if (peers.length === 0) {
            tasks.push(this.runBootstrapDiscovery())
        } else if (!this.options.redis || !this.redisHealthy) {
            // Only gossip over HTTP when Redis Pub/Sub isn't maintaining live presence
            const payload: DiscoveryGossipPayload = {
                sender: selfRecord,
                pods: this.options.registry.getAllActiveRecords(),
            }
            const sample = this.pickRandom(peers, this.options.gossipFanout)
            const sentUrls = new Set<string>()
            for (const peer of sample) {
                const normalized = normalizeBaseUrl(peer.internalUrl)
                if (!normalized || sentUrls.has(normalized)) continue
                sentUrls.add(normalized)
                tasks.push(this.sendGossipToUrl(normalized, payload, GOSSIP_TIMEOUT_MS))
            }
            // Refresh DNS/seeds gently to discover new pods after partitions
            if (this.options.dnsService || this.options.seeds.length > 0) {
                tasks.push(this.gossipWithDnsAndSeeds(payload, sentUrls))
            }
        }

        if (this.udpSocket && this.options.udpPort) {
            this.broadcastUdpBeacon(selfRecord, this.options.udpPort)
        }

        await Promise.allSettled(tasks)
    }

    private async runBootstrapDiscovery(): Promise<void> {
        if (this.stopping) return
        const selfRecord = this.options.registry.getSelf() ?? this.nextSelfRecord()
        const payload: DiscoveryGossipPayload = {
            sender: selfRecord,
            pods: this.options.registry.getAllActiveRecords(),
        }

        const tasks: Promise<unknown>[] = [
            this.gossipWithDnsAndSeeds(payload),
        ]

        if (this.options.redis) {
            tasks.push(this.loadPodsFromRedis())
        }

        if (this.options.devPortRange) {
            tasks.push(this.probeDevPorts(this.options.devPortRange, payload))
        }

        if (this.udpSocket && this.options.udpPort) {
            this.broadcastUdpBeacon(selfRecord, this.options.udpPort)
        }

        await Promise.allSettled(tasks)
    }

    private async tryRedisStart(selfRecord: PodInstanceRecord): Promise<void> {
        if (!this.options.redis || this.stopping) return
        try {
            await this.options.redis.set(
                this.podKey,
                JSON.stringify(selfRecord),
                "PX",
                this.options.instanceTtlMs,
            )
            if (this.stopping) return
            await this.options.redis.publish(
                this.presenceChannel,
                JSON.stringify({ type: "upsert", record: selfRecord }),
            )
            if (this.stopping) return
            await this.ensureRedisSubscriber()
            if (this.stopping) return
            this.markRedisUp()
            await this.loadPodsFromRedis()
        } catch (err) {
            if (!this.stopping) this.markRedisDown(err)
        }
    }

    private async tryRedisBeat(selfRecord: PodInstanceRecord): Promise<void> {
        if (!this.options.redis) return
        if (!this.redisHealthy && Date.now() < this.redisNextRetryAt) return
        try {
            await this.options.redis.set(
                this.podKey,
                JSON.stringify(selfRecord),
                "PX",
                this.options.instanceTtlMs,
            )
            await this.options.redis.publish(
                this.presenceChannel,
                JSON.stringify({ type: "upsert", record: selfRecord }),
            )
            if (!this.redisSub) {
                await this.ensureRedisSubscriber()
            }
            this.markRedisUp()
        } catch (err) {
            this.markRedisDown(err)
        }
    }

    private async ensureRedisSubscriber(): Promise<void> {
        if (!this.options.redis || this.redisSub || this.stopping) return
        const sub = await this.options.redis.duplicate()
        if (this.stopping) {
            try {
                sub.close()
            } catch {
                // Ignore close errors
            }
            return
        }
        await sub.subscribe(this.presenceChannel, (message) => {
            try {
                const parsed = JSON.parse(message) as {
                    type?: string
                    record?: PodInstanceRecord
                    appId?: string
                    instanceId?: string
                }
                if (parsed.type === "upsert" && parsed.record) {
                    this.options.registry.upsert(parsed.record)
                } else if (parsed.type === "leave" && parsed.appId && parsed.instanceId) {
                    this.options.registry.remove(parsed.appId, parsed.instanceId)
                }
            } catch {
                // Ignore malformed presence message
            }
        })
        await sub.subscribe(this.eventsChannel, (message) => {
            try {
                const envelope = JSON.parse(message) as DiscoveryEventEnvelope
                void this.dispatchIncomingEvent(envelope)
            } catch {
                // Ignore malformed event message
            }
        })
        if (this.stopping) {
            try {
                sub.close()
            } catch {
                // Ignore close errors
            }
            return
        }
        sub.onclose = () => {
            this.redisSub = null
        }
        this.redisSub = sub
    }

    private async loadPodsFromRedis(): Promise<void> {
        if (!this.options.redis || !this.redisHealthy) return
        try {
            const pattern = `${this.options.redisPrefix}:pod:*`
            const keys = await this.options.redis.keys(pattern)
            if (!Array.isArray(keys) || keys.length === 0) return
            await Promise.allSettled(
                keys.map(async (key) => {
                    const raw = await this.options.redis!.get(key)
                    if (!raw) return
                    const record = JSON.parse(raw) as PodInstanceRecord
                    this.options.registry.upsert(record)
                }),
            )
        } catch (err) {
            this.markRedisDown(err)
        }
    }

    private markRedisUp(): void {
        if (!this.redisHealthy && this.redisDownLogged) {
            this.options.logger?.info("Discovery Redis transport recovered; hybrid mesh active")
        }
        this.redisHealthy = true
        this.redisDownLogged = false
        this.redisNextRetryAt = 0
    }

    private markRedisDown(err: unknown): void {
        this.redisHealthy = false
        this.redisNextRetryAt = Date.now() + REDIS_RETRY_COOLDOWN_MS
        if (!this.redisDownLogged) {
            this.redisDownLogged = true
            this.options.logger?.warning(
                "Discovery Redis unavailable ({error}); continuing with P2P gossip mesh",
                { error: err instanceof Error ? err.message : String(err) },
            )
        }
    }

    private async initUdpBeacon(): Promise<void> {
        const udpPort = this.options.udpPort
        if (!udpPort || typeof Bun.udpSocket !== "function") return

        try {
            const socket = await Bun.udpSocket({
                port: udpPort,
                hostname: "127.0.0.1",
                socket: {
                    data: (_sock, buf) => {
                        try {
                            const raw = new TextDecoder().decode(buf)
                            const payloadJson = verifyUdpPacket(this.options.secret, raw)
                            if (!payloadJson) return
                            const record = JSON.parse(payloadJson) as PodInstanceRecord
                            if (
                                record.appId === this.options.selfAppId &&
                                record.instanceId === this.options.selfInstanceId
                            ) {
                                return
                            }
                            this.options.registry.upsert(record)
                        } catch {
                            // Ignore malformed UDP beacon
                        }
                    },
                },
            })
            if (this.stopping) {
                try {
                    socket.close()
                } catch {
                    // Ignore close errors
                }
                return
            }
            this.udpSocket = socket as unknown as { send(data: string, port: number, address: string): unknown; close(): void }
        } catch {
            if (this.stopping) return
            // Port likely already bound by another local dev process; use ephemeral sender socket
            try {
                const sender = (await Bun.udpSocket({
                    hostname: "127.0.0.1",
                })) as unknown as { send(data: string, port: number, address: string): unknown; close(): void }
                if (this.stopping) {
                    try {
                        sender.close()
                    } catch {
                        // Ignore close errors
                    }
                    return
                }
                this.udpSocket = sender
            } catch {
                this.udpSocket = null
            }
        }
    }

    private broadcastUdpBeacon(selfRecord: PodInstanceRecord, udpPort: number): void {
        if (!this.udpSocket) return
        try {
            const packet = signUdpPacket(this.options.secret, JSON.stringify(selfRecord))
            this.udpSocket.send(packet, udpPort, "127.0.0.1")
        } catch {
            // Ignore transient UDP send failures
        }
    }

    private async gossipWithDnsAndSeeds(
        payload: DiscoveryGossipPayload,
        excludeUrls?: ReadonlySet<string>,
    ): Promise<void> {
        const targets = new Set<string>()
        for (const seed of this.options.seeds) {
            const normalized = normalizeBaseUrl(seed)
            if (normalized) targets.add(normalized)
        }

        if (this.options.dnsService) {
            const dnsUrls = await this.resolveDnsTargets(this.options.dnsService)
            for (const url of dnsUrls) targets.add(url)
        }

        const selfUrl = this.options.registry.getSelf()?.internalUrl
        if (selfUrl) targets.delete(selfUrl)
        if (excludeUrls) {
            for (const url of excludeUrls) targets.delete(url)
        }

        await Promise.allSettled(
            [...targets].map((url) => this.sendGossipToUrl(url, payload, GOSSIP_TIMEOUT_MS)),
        )
    }

    private async resolveDnsTargets(dnsService: string): Promise<string[]> {
        const out: string[] = []
        try {
            const srv = await dns.resolveSrv(dnsService)
            for (const entry of srv) {
                const host = entry.name.replace(/\.$/, "")
                if (host && entry.port > 0) {
                    out.push(`http://${host}:${entry.port}`)
                }
            }
            if (out.length > 0) return out
        } catch {
            // Fall through to A/AAAA resolution
        }

        try {
            const addrs = await dns.resolve4(dnsService)
            for (const ip of addrs) {
                out.push(`http://${ip}:${this.options.selfPort}`)
            }
        } catch {
            // Ignore DNS lookup failure
        }

        return out
    }

    private async probeDevPorts(
        range: readonly [number, number],
        payload: DiscoveryGossipPayload,
    ): Promise<void> {
        const [start, end] = range
        const urls: string[] = []
        for (let port = start; port <= end; port++) {
            if (port === this.options.selfPort) continue
            urls.push(`http://127.0.0.1:${port}`)
        }
        await Promise.allSettled(
            urls.map((url) => this.sendGossipToUrl(url, payload, DEV_PROBE_TIMEOUT_MS)),
        )
    }

    private async sendGossipToUrl(
        baseUrlRaw: string,
        payload: DiscoveryGossipPayload,
        timeoutMs: number,
    ): Promise<void> {
        const parsed = validatePeerBaseUrl(baseUrlRaw)
        if (!parsed) return
        const base =
            parsed.origin +
            (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""))
        if (base === this.options.registry.getSelf()?.internalUrl) return

        const url = `${base}${DISCOVERY_GOSSIP_PATH}`
        const headers = new Headers({ "content-type": "application/json" })
        applySignedPeerHeaders(headers, {
            secret: this.options.secret,
            method: "POST",
            pathAndQuery: DISCOVERY_GOSSIP_PATH,
            sourceApp: this.options.selfAppId,
            sourceInstance: this.options.selfInstanceId,
            mode: "direct",
            hop: 1,
        })

        try {
            const res = await fetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(timeoutMs),
            })
            if (!res.ok) return
            const reply = (await res.json()) as DiscoveryGossipPayload
            if (reply?.sender) this.options.registry.upsert(reply.sender)
            if (Array.isArray(reply?.pods)) {
                for (const pod of reply.pods) {
                    this.options.registry.upsert(pod)
                }
            }
        } catch {
            // Unreachable probe/peer — silently ignored during gossip
        }
    }

    private async sendEventToUrl(
        baseUrlRaw: string,
        envelope: DiscoveryEventEnvelope,
    ): Promise<void> {
        const parsed = validatePeerBaseUrl(baseUrlRaw)
        if (!parsed) return
        const base =
            parsed.origin +
            (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""))
        const url = `${base}${DISCOVERY_EVENTS_PATH}`
        const headers = new Headers({ "content-type": "application/json" })
        applySignedPeerHeaders(headers, {
            secret: this.options.secret,
            method: "POST",
            pathAndQuery: DISCOVERY_EVENTS_PATH,
            sourceApp: this.options.selfAppId,
            sourceInstance: this.options.selfInstanceId,
            mode: "direct",
            hop: 1,
        })

        try {
            await fetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify(envelope),
                signal: AbortSignal.timeout(GOSSIP_TIMEOUT_MS),
            })
        } catch {
            // Best-effort event delivery
        }
    }

    private markEventSeen(eventId: string): boolean {
        const now = Date.now()
        if (this.seenEvents.size >= MAX_EVENT_DEDUPE_SIZE) {
            for (const [id, exp] of this.seenEvents) {
                if (exp <= now) this.seenEvents.delete(id)
            }
            if (this.seenEvents.size >= MAX_EVENT_DEDUPE_SIZE) {
                const oldest = this.seenEvents.keys().next()
                if (!oldest.done) this.seenEvents.delete(oldest.value)
            }
        }
        const existing = this.seenEvents.get(eventId)
        if (existing !== undefined && existing > now) {
            return false
        }
        this.seenEvents.set(eventId, now + EVENT_DEDUPE_TTL_MS)
        return true
    }

    private pickRandom<T>(items: T[], count: number): T[] {
        if (items.length <= count) return items
        const copy = [...items]
        for (let i = copy.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1))
            const tmp = copy[i]!
            copy[i] = copy[j]!
            copy[j] = tmp
        }
        return copy.slice(0, count)
    }
}
