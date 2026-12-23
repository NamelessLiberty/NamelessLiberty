import type { ConnectionAdapter } from "../types"
import { fetchJson, refreshOAuth2Token } from "./oauth-helper"

export const traktAdapter: ConnectionAdapter = {
  id: "trakt",
  name: "Trakt",
  category: "media",
  description: "Scrobble movies and TV episodes and sync watchlists via Trakt.",
  authType: "oauth2",
  defaultApiUrl: "https://api.trakt.tv",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://trakt.tv",
    authorizationPath: "/oauth/authorize",
    tokenUrlBase: "https://api.trakt.tv",
    tokenPath: "/oauth/token",
    scopes: [],
  },
  settingsSchema: [
    { key: "scrobblePlayback", label: "Scrobble media playback", type: "boolean", defaultValue: true },
    { key: "syncWatchlist", label: "Sync watchlist", type: "boolean", defaultValue: true },
  ],
  async fetchProfile(credentials, apiUrl, options) {
    const base = apiUrl.replace(/\/$/, "")
    const headers: Record<string, string> = {
      authorization: `Bearer ${credentials.accessToken ?? ""}`,
      "trakt-api-version": "2",
    }
    if (options?.clientId) {
      headers["trakt-api-key"] = options.clientId
    }
    const data = await fetchJson<{
      user: { username: string; name?: string; ids?: { slug?: string }; images?: { avatar?: { full?: string } } }
    }>(`${base}/users/settings`, { headers })
    const slug = data.user.ids?.slug ?? data.user.username
    return {
      externalId: slug,
      externalUsername: data.user.username,
      externalDisplayName: data.user.name ?? data.user.username,
      externalAvatarUrl: data.user.images?.avatar?.full ?? null,
      externalUrl: `https://trakt.tv/users/${slug}`,
    }
  },
  refreshToken: ({ refreshToken, clientId, clientSecret, apiUrl }) =>
    refreshOAuth2Token({
      tokenUrl: `${apiUrl.replace(/\/$/, "")}/oauth/token`,
      refreshToken,
      clientId,
      clientSecret,
    }),
}
