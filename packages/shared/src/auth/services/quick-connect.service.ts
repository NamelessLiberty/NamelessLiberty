import {
    generateHexId,
    generatePairingCode,
    generateRandomToken,
    normalizePairingCode,
    type ClientType,
    type EphemeralStore,
} from "../../auth-core/index.ts"

const QUICK_CONNECT_TTL_SECONDS = 300

interface QuickConnectRecord {
    id: string
    code: string
    normalizedCode: string
    secret: string
    clientType: ClientType
    deviceName: string
    ipAddress: string | null
    userAgent: string | null
    status: "pending" | "approved"
    approvedByUserId: string | null
    expiresAt: string
    createdAt: string
}

export function createQuickConnectService(options: {
    store: EphemeralStore
    qrBaseUrl?: string
}) {
    const { store, qrBaseUrl } = options

    async function init(input: {
        clientType?: ClientType
        deviceName?: string
        ipAddress?: string | null
        userAgent?: string | null
    }) {
        const code = generatePairingCode()
        const normalizedCode = normalizePairingCode(code)
        const secret = generateRandomToken(32)
        const expiresAt = new Date(Date.now() + QUICK_CONNECT_TTL_SECONDS * 1000).toISOString()

        const record: QuickConnectRecord = {
            id: generateHexId(),
            code,
            normalizedCode,
            secret,
            clientType: input.clientType ?? "tv",
            deviceName: input.deviceName?.trim() || "Unknown Device",
            ipAddress: input.ipAddress ?? null,
            userAgent: input.userAgent ?? null,
            status: "pending",
            approvedByUserId: null,
            expiresAt,
            createdAt: new Date().toISOString(),
        }

        await Promise.all([
            store.setJson(`qc:code:${normalizedCode}`, record, QUICK_CONNECT_TTL_SECONDS),
            store.setJson(`qc:secret:${secret}`, record, QUICK_CONNECT_TTL_SECONDS),
        ])

        return {
            code,
            secret,
            expiresAt,
            expiresInSeconds: QUICK_CONNECT_TTL_SECONDS,
            qrUrl: qrBaseUrl ? `${qrBaseUrl}?code=${encodeURIComponent(code)}` : null,
        }
    }

    async function inspect(code: string) {
        const normalized = normalizePairingCode(code)
        const record = await store.getJson<QuickConnectRecord>(`qc:code:${normalized}`)
        if (!record) return null
        if (new Date(record.expiresAt).getTime() <= Date.now()) return null
        return {
            code: record.code,
            clientType: record.clientType,
            deviceName: record.deviceName,
            ipAddress: record.ipAddress,
            status: record.status,
            expiresAt: record.expiresAt,
        }
    }

    async function approve(userId: string, code: string): Promise<boolean> {
        const normalized = normalizePairingCode(code)
        const record = await store.getDelJson<QuickConnectRecord>(`qc:code:${normalized}`)
        if (!record) return false
        const remainingSeconds = Math.floor((new Date(record.expiresAt).getTime() - Date.now()) / 1000)
        if (remainingSeconds <= 0) return false

        const updated: QuickConnectRecord = {
            ...record,
            status: "approved",
            approvedByUserId: userId,
        }
        await store.setJson(`qc:secret:${record.secret}`, updated, Math.max(30, remainingSeconds))
        return true
    }

    async function consumeIfApproved(secret: string): Promise<
        | { status: "not_found" }
        | { status: "pending" }
        | {
              status: "approved"
              userId: string
              clientType: ClientType
              deviceName: string
          }
    > {
        const record = await store.getJson<QuickConnectRecord>(`qc:secret:${secret}`)
        if (!record || new Date(record.expiresAt).getTime() <= Date.now()) {
            return { status: "not_found" }
        }
        if (record.status !== "approved" || !record.approvedByUserId) {
            return { status: "pending" }
        }

        // Atomic consume guarantees the pairing secret can only mint ONE session
        const consumed = await store.getDelJson<QuickConnectRecord>(`qc:secret:${secret}`)
        if (!consumed || consumed.status !== "approved" || !consumed.approvedByUserId) {
            return { status: "not_found" }
        }
        await store.del(`qc:code:${consumed.normalizedCode}`)

        return {
            status: "approved",
            userId: consumed.approvedByUserId,
            clientType: consumed.clientType,
            deviceName: consumed.deviceName,
        }
    }

    return {
        init,
        inspect,
        approve,
        consumeIfApproved,
    }
}

export type QuickConnectService = ReturnType<typeof createQuickConnectService>
