import { mock } from "bun:test"
import { randomBytes } from "node:crypto"
import { Elysia } from "elysia"
import { treaty } from "@elysia/eden"

export interface MockUser {
    id: string
    username: string
    email: string
    displayName: string | null
    avatarUrl: string | null
    totpEnabled: boolean
    emailMfaEnabled: boolean
    securityVersion: number
}

export const ALICE: MockUser = {
    id: "user-alice",
    username: "alice",
    email: "alice@example.com",
    displayName: "Alice",
    avatarUrl: null,
    totpEnabled: false,
    emailMfaEnabled: false,
    securityVersion: 1,
}

export const BOB: MockUser = {
    id: "user-bob",
    username: "bob",
    email: "bob@example.com",
    displayName: "Bob",
    avatarUrl: null,
    totpEnabled: false,
    emailMfaEnabled: false,
    securityVersion: 1,
}

export const USERS_BY_ID = new Map<string, MockUser>([
    [ALICE.id, ALICE],
    [BOB.id, BOB],
])

export const TOKEN_ALICE = "test-user-alice"
export const TOKEN_BOB = "test-user-bob"

// ---------------------------------------------------------------------------
// In-memory Prisma 8 Mongo ORM collection
// ---------------------------------------------------------------------------
type Row = Record<string, any>

export class MemoryCollection {
    rows: Row[] = []

    clear() {
        this.rows = []
    }

    where(filter: Record<string, any>) {
        const matches = (row: Row) =>
            Object.entries(filter).every(([k, v]) => {
                if (v === undefined) return true
                return (row[k] ?? null) === (v ?? null)
            })

        return {
            first: async () => {
                const found = this.rows.find(matches)
                return found ? { ...found } : null
            },
            all: async () => this.rows.filter(matches).map((r) => ({ ...r })),
            updateFirst: async (data: Record<string, any>) => {
                const idx = this.rows.findIndex(matches)
                if (idx === -1) return null
                const updated = { ...this.rows[idx]!, ...data }
                this.rows[idx] = updated
                return { ...updated }
            },
            deleteFirst: async () => {
                const idx = this.rows.findIndex(matches)
                if (idx === -1) return null
                const [removed] = this.rows.splice(idx, 1)
                return removed ? { ...removed } : null
            },
        }
    }

    async all() {
        return this.rows.map((r) => ({ ...r }))
    }

    async create(data: Record<string, any>) {
        const now = new Date()
        const row: Row = {
            ...data,
            id: data.id ?? randomBytes(16).toString("hex"),
            createdAt: data.createdAt ?? now,
            updatedAt: data.updatedAt ?? now,
        }
        this.rows.push(row)
        return { ...row }
    }
}

/**
 * Add your app's Prisma collections here as you extend `contract.prisma`.
 */
export const mockDb = {
    config: new MemoryCollection(),
}

export const mockRedisStore = new Map<string, string>()

// Register module mocks BEFORE importing your route modules or `src/app.ts`
mock.module("../../src/libs/prisma/db.ts", () => ({
    db: { orm: mockDb },
    mongoDb: undefined,
    mongoClient: undefined,
    mongoDbName: undefined,
    contract: {},
}))

mock.module("../../src/libs/redis/index.ts", () => ({
    redis: {
        ping: async () => "PONG",
        get: async (key: string) => mockRedisStore.get(key) ?? null,
        set: async (key: string, val: string) => {
            mockRedisStore.set(key, val)
            return "OK"
        },
        del: async (key: string) => {
            mockRedisStore.delete(key)
            return 1
        },
        expire: async () => 1,
    },
}))

mock.module("../../src/libs/session.ts", () => ({
    // Elysia v2 uses `.derive("global", ...)` (not `{ as: "global" }`)
    sessionPlugin: new Elysia({ name: "mock-session-plugin" }).derive(
        "global",
        ({ headers }) => {
            const auth = headers.authorization ?? ""
            const match = /^Bearer test-(.+)$/.exec(auth)
            const user = match ? (USERS_BY_ID.get(match[1]!) ?? null) : null
            return {
                user,
                isService: headers["x-test-service"] === "1",
            }
        },
    ),
}))

/**
 * Helper to create a lightweight in-memory Elysia test app from route plugins
 * and bind it directly to Eden Treaty (`treaty(app)`) or `app.handle(new Request(...))`.
 */
export function createTreatyClient<T extends Elysia<any, any, any, any, any, any, any>>(app: T) {
    return treaty(app)
}

export function authHeaders(
    token: string,
    extra?: Record<string, string>,
): Record<string, string> {
    return {
        authorization: `Bearer ${token}`,
        ...extra,
    }
}

export async function handleRequest(
    app: { handle: (request: Request) => Response | Promise<Response> },
    path: string,
    init: {
        method?: string
        token?: string
        headers?: Record<string, string>
        body?: unknown
    } = {},
): Promise<Response> {
    const headers = new Headers(init.headers)
    if (init.token) {
        headers.set("authorization", `Bearer ${init.token}`)
    }
    if (init.body !== undefined && !headers.has("content-type")) {
        headers.set("content-type", "application/json")
    }
    const req = new Request(`http://localhost${path}`, {
        method: init.method ?? "GET",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    })
    return app.handle(req)
}

export function resetAllMocks() {
    for (const col of Object.values(mockDb)) {
        col.clear()
    }
    mockRedisStore.clear()
}
