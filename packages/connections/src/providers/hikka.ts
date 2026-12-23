import type { ConnectionAdapter } from "../types"
import { fetchJson, refreshOAuth2Token } from "./oauth-helper"

export const hikkaAdapter: ConnectionAdapter = {
  id: "hikka",
  name: "Hikka",
  category: "anime",
  description: "Sync anime and manga lists with Hikka.",
  authType: "oauth2",
  defaultApiUrl: "https://api.hikka.io",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://hikka.io",
    authorizationPath: "/oauth",
    tokenUrlBase: "https://api.hikka.io",
    tokenPath: "/auth/token",
    scopes: [],
    buildAuthUrl: ({ clientId, state }) => {
      const url = new URL("https://hikka.io/oauth")
      url.searchParams.set("reference", clientId)
      url.searchParams.set("scope", "user-details,watchlist,readlist")
      url.searchParams.set("state", state)
      return url.toString()
    },
    exchangeCode: async ({ code, clientSecret, apiUrl }) => {
      const base = apiUrl.replace(/\/$/, "")
      const res = await fetchJson<{ expiration?: number; secret?: string }>(`${base}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ request_reference: code, client_secret: clientSecret }),
      })
      if (!res.secret) throw new Error("Missing secret in Hikka token response")
      const nowSec = Math.floor(Date.now() / 1000)
      return {
        accessToken: res.secret,
        expiresIn: res.expiration && res.expiration > nowSec ? res.expiration - nowSec : undefined,
      }
    },
  },
  settingsSchema: [
    { key: "autoUpdateList", label: "Auto-update watch/read progress", type: "boolean", defaultValue: true },
  ],
  async fetchProfile(credentials, apiUrl) {
    const base = apiUrl.replace(/\/$/, "")
    const user = await fetchJson<{ username: string; avatar?: string }>(
      `${base}/user/me`,
      { headers: { auth: credentials.accessToken ?? "", authorization: `Bearer ${credentials.accessToken ?? ""}` } }
    )
    return {
      externalId: user.username,
      externalUsername: user.username,
      externalDisplayName: user.username,
      externalAvatarUrl: user.avatar ?? null,
      externalUrl: `https://hikka.io/u/${user.username}`,
    }
  },
  refreshToken: ({ refreshToken, clientId, clientSecret, apiUrl }) =>
    refreshOAuth2Token({
      tokenUrl: `${apiUrl.replace(/\/$/, "")}/auth/token`,
      refreshToken,
      clientId,
      clientSecret,
    }),
}
