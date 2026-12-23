import type { ConnectionAdapter } from "../types"
import { fetchJson, refreshOAuth2Token } from "./oauth-helper"

export const simklAdapter: ConnectionAdapter = {
  id: "simkl",
  name: "Simkl",
  category: "media",
  description: "Track movies, TV shows, and anime on Simkl.",
  authType: "oauth2",
  defaultApiUrl: "https://api.simkl.com",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://simkl.com",
    authorizationPath: "/oauth/authorize",
    tokenUrlBase: "https://api.simkl.com",
    tokenPath: "/oauth/token",
    scopes: [],
    tokenContentType: "json",
  },
  settingsSchema: [
    { key: "autoUpdateList", label: "Auto-update watch progress", type: "boolean", defaultValue: true },
  ],
  async fetchProfile(credentials, apiUrl) {
    const base = apiUrl.replace(/\/$/, "")
    const data = await fetchJson<{
      user: { name: string; avatar?: string }
      account?: { id?: number }
    }>(`${base}/users/settings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.accessToken ?? ""}`,
      },
    })
    const id = String(data.account?.id ?? data.user.name)
    return {
      externalId: id,
      externalUsername: data.user.name,
      externalDisplayName: data.user.name,
      externalAvatarUrl: data.user.avatar ?? null,
      externalUrl: `https://simkl.com/${id}`,
    }
  },
  refreshToken: ({ refreshToken, clientId, clientSecret, apiUrl }) =>
    refreshOAuth2Token({
      tokenUrl: `${apiUrl.replace(/\/$/, "")}/oauth/token`,
      refreshToken,
      clientId,
      clientSecret,
      contentType: "json",
    }),
}
