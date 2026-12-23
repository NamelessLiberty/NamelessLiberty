import type { ConnectionAdapter } from "../types"
import { fetchJson, refreshOAuth2Token } from "./oauth-helper"

export const discordAdapter: ConnectionAdapter = {
  id: "discord",
  name: "Discord",
  category: "social",
  description: "Link your Discord account for profile sync and Rich Presence.",
  authType: "oauth2",
  defaultApiUrl: "https://discord.com/api/v10",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://discord.com",
    authorizationPath: "/oauth2/authorize",
    tokenUrlBase: "https://discord.com/api",
    tokenPath: "/oauth2/token",
    scopes: ["identify"],
  },
  settingsSchema: [
    { key: "richPresence", label: "Share playback activity", type: "boolean", defaultValue: false },
  ],
  async fetchProfile(credentials, apiUrl) {
    const base = apiUrl.replace(/\/$/, "")
    const user = await fetchJson<{
      id: string
      username: string
      global_name?: string | null
      avatar?: string | null
    }>(`${base}/users/@me`, {
      headers: { authorization: `Bearer ${credentials.accessToken ?? ""}` },
    })
    const avatarUrl = user.avatar
      ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
      : null
    return {
      externalId: user.id,
      externalUsername: user.username,
      externalDisplayName: user.global_name ?? user.username,
      externalAvatarUrl: avatarUrl,
      externalUrl: `https://discord.com/users/${user.id}`,
    }
  },
  refreshToken: ({ refreshToken, clientId, clientSecret, apiUrl }) =>
    refreshOAuth2Token({
      tokenUrl: `${apiUrl.replace(/\/$/, "")}/oauth2/token`,
      refreshToken,
      clientId,
      clientSecret,
    }),
}
