import { beforeEach, describe, expect, test } from "bun:test"
import { Elysia, t } from "elysia"
import {
    ALICE,
    authHeaders,
    createTreatyClient,
    handleRequest,
    resetAllMocks,
    TOKEN_ALICE,
} from "./helpers/harness.ts"

// Import mocked `sessionPlugin` AFTER harness registers `mock.module`
const { sessionPlugin } = await import("../src/libs/session.ts")
const { defaultsConfig } = await import("../src/libs/config/defaults.ts")

/**
 * Starter unit test following Elysia v2's recommended patterns:
 * https://next.elysiajs.com/patterns/unit-test/
 *
 * - Mount your route plugins onto a test `Elysia` instance
 * - Use `treaty(app)` for end-to-end type-safe assertions
 * - Use `app.handle(new Request(...))` for raw HTTP / status / header checks
 */
const testApp = new Elysia({ name: "template-test-app" })
    .use(sessionPlugin)
    .get(
        "/example",
        {
            response: {
                200: t.Object({ userId: t.String(), app: t.String() }),
                401: t.Object({ error: t.String() }),
            },
        },
        ({ user, status }) => {
            if (!user) return status(401, { error: "Unauthorized" })
            return { userId: user.id, app: defaultsConfig.id }
        },
    )
    .get(
        "/example/public",
        {
            public: true,
            response: {
                200: t.Object({ ok: t.Boolean(), app: t.String() }),
            },
        },
        () => ({ ok: true, app: defaultsConfig.id }),
    )

const api = createTreatyClient(testApp)

beforeEach(() => {
    resetAllMocks()
})

describe("Elysia unit tests (treaty & app.handle)", () => {
    test("Eden Treaty calls public route in-memory with full type safety", async () => {
        const { data, error, status } = await api.example.public.get()
        expect(error).toBeNull()
        expect(status).toBe(200)
        expect(data).toEqual({ ok: true, app: defaultsConfig.id })
    })

    test("protected route rejects unauthenticated requests via app.handle()", async () => {
        const res = await handleRequest(testApp, "/example")
        expect(res.status).toBe(401)
    })

    test("protected route resolves authenticated user via Eden Treaty", async () => {
        const { data, error, status } = await api.example.get({
            headers: authHeaders(TOKEN_ALICE),
        })
        expect(error).toBeNull()
        expect(status).toBe(200)
        expect(data).toEqual({ userId: ALICE.id, app: defaultsConfig.id })
    })
})
