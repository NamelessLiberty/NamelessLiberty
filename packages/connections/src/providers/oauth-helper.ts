export async function refreshOAuth2Token(params: {
  tokenUrl: string
  refreshToken: string
  clientId: string
  clientSecret: string
  headers?: Record<string, string>
  contentType?: "form" | "json"
}): Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }> {
  const payload = {
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
    client_id: params.clientId,
    client_secret: params.clientSecret,
  }
  const isJson = params.contentType === "json"
  const res = await fetch(params.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": isJson ? "application/json" : "application/x-www-form-urlencoded",
      accept: "application/json",
      ...params.headers,
    },
    body: isJson ? JSON.stringify(payload) : new URLSearchParams(payload),
  })
  if (!res.ok) {
    throw new Error(`OAuth token refresh failed (${res.status})`)
  }
  const data = (await res.json()) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
  }
  if (!data.access_token) {
    throw new Error("Missing access_token in refresh response")
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
  }
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) {
    throw new Error(`Request to ${url} failed (${res.status})`)
  }
  return (await res.json()) as T
}
