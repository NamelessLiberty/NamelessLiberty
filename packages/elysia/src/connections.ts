export interface UserConnectionCredentialResponse {
  connectionId: string
  provider: string
  label: string | null
  apiUrl: string
  credentials: {
    accessToken?: string
    refreshToken?: string
    expiresAt?: string
    apiKey?: string
    username?: string
    password?: string
    sessionKey?: string
  }
  settings: Record<string, unknown>
}

/**
 * Helper for any NamelessLiberty backend (e.g. Borealis, Apertune) to fetch
 * auto-refreshed connection credentials and custom apiUrl from Eleuthia.
 */
export async function getUserConnectionCredential(
  eleuthiaUrl: string,
  internalSecret: string,
  params: { userId: string; provider: string; connectionId?: string }
): Promise<UserConnectionCredentialResponse | null> {
  const base = eleuthiaUrl.replace(/\/$/, "")
  const qs = new URLSearchParams({ userId: params.userId })
  if (params.connectionId) qs.set("connectionId", params.connectionId)

  const res = await fetch(`${base}/eleuthia/connections/${encodeURIComponent(params.provider)}/credential?${qs.toString()}`, {
    headers: { "x-service-secret": internalSecret },
  })
  if (!res.ok) return null
  return (await res.json()) as UserConnectionCredentialResponse
}
