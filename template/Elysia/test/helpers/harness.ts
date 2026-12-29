import { mock } from "bun:test"
import {
    ALICE,
    BOB,
    CHARLIE,
    MemoryCollection,
    TOKEN_ALICE,
    TOKEN_BOB,
    TOKEN_CHARLIE,
    USERS_BY_ID,
    authHeaders,
    createMockRedis,
    createMockSessionPlugin,
    createTreatyClient,
    handleRequest,
    type MockUser,
} from "@namelessliberty/shared/testing"

export {
    ALICE,
    BOB,
    CHARLIE,
    MemoryCollection,
    TOKEN_ALICE,
    TOKEN_BOB,
    TOKEN_CHARLIE,
    USERS_BY_ID,
    authHeaders,
    createTreatyClient,
    handleRequest,
    type MockUser,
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
    redis: createMockRedis(mockRedisStore),
}))

mock.module("../../src/libs/session.ts", () => ({
    sessionPlugin: createMockSessionPlugin(USERS_BY_ID),
}))

export function resetAllMocks() {
    for (const col of Object.values(mockDb)) {
        col.clear()
    }
    mockRedisStore.clear()
}
