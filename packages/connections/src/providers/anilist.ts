import type { ConnectionAdapter } from "../types"
import { fetchJson, refreshOAuth2Token } from "./oauth-helper"

export const anilistAdapter: ConnectionAdapter = {
  id: "anilist",
  name: "AniList",
  category: "anime",
  description: "Sync anime and manga lists and profile from AniList.",
  authType: "oauth2",
  defaultApiUrl: "https://graphql.anilist.co",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://anilist.co",
    authorizationPath: "/api/v2/oauth/authorize",
    tokenUrlBase: "https://anilist.co",
    tokenPath: "/api/v2/oauth/token",
    scopes: [],
    tokenContentType: "json",
  },
  settingsSchema: [
    { key: "autoUpdateList", label: "Auto-update watch/read progress", type: "boolean", defaultValue: true },
    { key: "syncScore", label: "Sync ratings", type: "boolean", defaultValue: true },
  ],
  async fetchProfile(credentials, apiUrl) {
    const query = `query { Viewer { id name avatar { large } siteUrl statistics { anime { count episodesWatched } manga { count chaptersRead } } } }`
    const res = await fetchJson<{
      data?: {
        Viewer?: {
          id: number
          name: string
          avatar?: { large?: string }
          siteUrl?: string
          statistics?: Record<string, unknown>
        }
      }
    }>(apiUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${credentials.accessToken ?? ""}`,
      },
      body: JSON.stringify({ query }),
    })
    const viewer = res.data?.Viewer
    if (!viewer) throw new Error("Failed to load AniList Viewer")
    return {
      externalId: String(viewer.id),
      externalUsername: viewer.name,
      externalDisplayName: viewer.name,
      externalAvatarUrl: viewer.avatar?.large ?? null,
      externalUrl: viewer.siteUrl ?? `https://anilist.co/user/${viewer.name}`,
      metadata: viewer.statistics ?? {},
    }
  },
  refreshToken: ({ refreshToken, clientId, clientSecret }) =>
    refreshOAuth2Token({
      tokenUrl: "https://anilist.co/api/v2/oauth/token",
      refreshToken,
      clientId,
      clientSecret,
      contentType: "json",
    }),
}
