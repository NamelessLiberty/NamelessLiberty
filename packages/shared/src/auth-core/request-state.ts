import type { AuthSession } from "./types.ts"

const publicRequests = new WeakSet<Request>()
const protectedRequests = new WeakSet<Request>()
const requestAuthSessions = new WeakMap<Request, AuthSession>()

export function markRequestPublic(request: Request): void {
    publicRequests.add(request)
}

export function isRequestPublic(request: Request): boolean {
    return publicRequests.has(request)
}

export function markRequestProtected(request: Request): void {
    protectedRequests.add(request)
}

export function isRequestProtected(request: Request): boolean {
    return protectedRequests.has(request)
}

export function setRequestAuthSession(request: Request, session: AuthSession): void {
    requestAuthSessions.set(request, session)
}

export function getRequestAuthSession(request: Request): AuthSession | undefined {
    return requestAuthSessions.get(request)
}

export function emptyAuthSession(isService = false): AuthSession {
    return {
        valid: false,
        kind: isService ? "service" : null,
        user: null,
        sessionId: null,
        apiKeyId: null,
        clientId: null,
        isService,
        scopes: [],
        roles: [],
        permissions: [],
        amr: [],
        authTime: null,
    }
}

export const markPublicTransform = ({ request }: { request: Request }) => {
    markRequestPublic(request)
}
