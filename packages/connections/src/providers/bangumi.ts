import type { ConnectionAdapter } from "../types"
import { fetchJson, refreshOAuth2Token } from "./oauth-helper"

export const bangumiAdapter: ConnectionAdapter = {
  id: "bangumi",
  name: "Bangumi",
  category: "anime",
  description: "Sync anime, manga, and game collections with Bangumi (supports custom mirror API URL).",
  authType: "oauth2",
  defaultApiUrl: "https://api.bgm.tv",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://bgm.tv",
    authorizationPath: "/oauth/authorize",
    tokenUrlBase: "https://bgm.tv",
    tokenPath: "/oauth/access_token",
    scopes: [],
  },
  settingsSchema: [
    { key: "autoUpdateList", label: "Auto-update watch/read progress", type: "boolean", defaultValue: true },
  ],
  async fetchProfile(credentials, apiUrl) {
    const base = apiUrl.replace(/\/$/, "")
    const user = await fetchJson<{
      id: number
      username: string
      nickname?: string
      avatar?: { large?: string }
      url?: string
    }>(`${base}/v0/me`, {
      headers: {
        authorization: `Bearer ${credentials.accessToken ?? ""}`,
        "user-agent": "NamelessLiberty/Eleuthia",
      },
    })
    return {
      externalId: String(user.id),
      externalUsername: user.username,
      externalDisplayName: user.nickname ?? user.username,
      externalAvatarUrl: user.avatar?.large ?? null,
      externalUrl: user.url ?? `https://bgm.tv/user/${user.username}`,
    }
  },
  refreshToken: ({ refreshToken, clientId, clientSecret }) =>
    refreshOAuth2Token({
      tokenUrl: "https://bgm.tv/oauth/access_token",
      refreshToken,
      clientId,
      clientSecret,
    }),
}
