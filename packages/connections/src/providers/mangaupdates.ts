import type { ConnectionAdapter } from "../types"
import { fetchJson } from "./oauth-helper"

export const mangaupdatesAdapter: ConnectionAdapter = {
  id: "mangaupdates",
  name: "MangaUpdates",
  category: "manga",
  description: "Sync manga lists and reading progress with MangaUpdates.",
  authType: "credentials",
  defaultApiUrl: "https://api.mangaupdates.com/v1",
  supportsCustomApiUrl: true,
  credentialFields: [
    { key: "username", label: "Username", placeholder: "MangaUpdates username", required: true },
    { key: "password", label: "Password", placeholder: "MangaUpdates password", secret: true, required: true },
  ],
  settingsSchema: [
    { key: "autoUpdateList", label: "Auto-update reading progress", type: "boolean", defaultValue: true },
  ],
  async prepareCredentials(credentials, apiUrl) {
    if (credentials.accessToken) return credentials
    if (!credentials.username || !credentials.password) {
      throw new Error("Username and password are required for MangaUpdates login")
    }
    const base = apiUrl.replace(/\/$/, "")
    const data = await fetchJson<{ context?: { session_token?: string } }>(`${base}/account/login`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        username: credentials.username,
        password: credentials.password,
      }),
    })
    const sessionToken = data.context?.session_token
    if (!sessionToken) {
      throw new Error("MangaUpdates login did not return a session token")
    }
    return {
      accessToken: sessionToken,
      username: credentials.username,
    }
  },
  async fetchProfile(credentials, apiUrl) {
    const base = apiUrl.replace(/\/$/, "")
    const token = credentials.accessToken ?? credentials.apiKey ?? ""
    const user = await fetchJson<{ user_id: number; username: string; avatar?: { url?: string | { original?: string } } }>(
      `${base}/account/profile`,
      { headers: { authorization: `Bearer ${token}` } }
    )
    const avatarUrl = typeof user.avatar?.url === "string" ? user.avatar.url : user.avatar?.url?.original ?? null
    return {
      externalId: String(user.user_id),
      externalUsername: user.username,
      externalDisplayName: user.username,
      externalAvatarUrl: avatarUrl,
      externalUrl: `https://www.mangaupdates.com/members.html?id=${user.user_id}`,
    }
  },
}
