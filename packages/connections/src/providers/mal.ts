import type { ConnectionAdapter } from "../types"
import { fetchJson, refreshOAuth2Token } from "./oauth-helper"

export const malAdapter: ConnectionAdapter = {
  id: "mal",
  name: "MyAnimeList",
  category: "anime",
  description: "Sync anime and manga lists from MyAnimeList.",
  authType: "oauth2",
  defaultApiUrl: "https://api.myanimelist.net/v2",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://myanimelist.net",
    authorizationPath: "/v1/oauth2/authorize",
    tokenUrlBase: "https://myanimelist.net",
    tokenPath: "/v1/oauth2/token",
    scopes: [],
    usePkce: true,
  },
  settingsSchema: [
    { key: "autoUpdateList", label: "Auto-update watch/read progress", type: "boolean", defaultValue: true },
  ],
  async fetchProfile(credentials, apiUrl) {
    const base = apiUrl.replace(/\/$/, "")
    const user = await fetchJson<{ id: number; name: string; picture?: string }>(
      `${base}/users/@me`,
      { headers: { authorization: `Bearer ${credentials.accessToken ?? ""}` } }
    )
    return {
      externalId: String(user.id),
      externalUsername: user.name,
      externalDisplayName: user.name,
      externalAvatarUrl: user.picture ?? null,
      externalUrl: `https://myanimelist.net/profile/${user.name}`,
    }
  },
  refreshToken: ({ refreshToken, clientId, clientSecret }) =>
    refreshOAuth2Token({
      tokenUrl: "https://myanimelist.net/v1/oauth2/token",
      refreshToken,
      clientId,
      clientSecret,
    }),
}
