import { createHash } from "node:crypto"
import type { ConnectionAdapter } from "../types"
import { fetchJson } from "./oauth-helper"

function generateLastFmSignature(params: Record<string, string>, secret: string): string {
  const sortedKeys = Object.keys(params)
    .filter((k) => k !== "format" && k !== "callback" && k !== "api_sig")
    .sort()
  let sigStr = ""
  for (const k of sortedKeys) {
    sigStr += `${k}${params[k]}`
  }
  sigStr += secret
  return createHash("md5").update(sigStr, "utf8").digest("hex")
}

export const lastfmAdapter: ConnectionAdapter = {
  id: "lastfm",
  name: "Last.fm",
  category: "music",
  description: "Scrobble tracks and sync listening history via Last.fm OAuth.",
  authType: "oauth2",
  defaultApiUrl: "https://ws.audioscrobbler.com/2.0",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://www.last.fm",
    authorizationPath: "/api/auth/",
    tokenUrlBase: "https://ws.audioscrobbler.com/2.0",
    tokenPath: "/",
    scopes: [],
    buildAuthUrl: ({ clientId, callbackUrl, state }) => {
      const cbUrl = new URL(callbackUrl)
      cbUrl.searchParams.set("state", state)
      const url = new URL("https://www.last.fm/api/auth/")
      url.searchParams.set("api_key", clientId)
      url.searchParams.set("cb", cbUrl.toString())
      return url.toString()
    },
    exchangeCode: async ({ code, clientId, clientSecret, apiUrl }) => {
      const base = apiUrl.replace(/\/$/, "")
      const params: Record<string, string> = {
        method: "auth.getSession",
        api_key: clientId,
        token: code,
      }
      params.api_sig = generateLastFmSignature(params, clientSecret)
      const query = new URLSearchParams({ ...params, format: "json" })
      const res = await fetchJson<{
        session?: { name: string; key: string }
        error?: number
        message?: string
      }>(`${base}/?${query.toString()}`)
      if (!res.session || res.error) {
        throw new Error(res.message || "Last.fm session authorization failed")
      }
      return {
        accessToken: res.session.key,
        extraCredentials: {
          apiKey: clientId,
          sessionKey: res.session.key,
          username: res.session.name,
        },
      }
    },
  },
  settingsSchema: [
    { key: "scrobbleMusic", label: "Scrobble music playback", type: "boolean", defaultValue: true },
    { key: "nowPlaying", label: "Update Now Playing", type: "boolean", defaultValue: true },
  ],
  async fetchProfile(credentials, apiUrl, options) {
    const base = apiUrl.replace(/\/$/, "")
    const params = new URLSearchParams({
      method: "user.getInfo",
      api_key: credentials.apiKey ?? options?.clientId ?? "",
      sk: credentials.sessionKey ?? credentials.accessToken ?? "",
      format: "json",
    })
    if (credentials.username) {
      params.set("user", credentials.username)
    }
    const data = await fetchJson<{
      user?: { name: string; realname?: string; url?: string; image?: Array<{ "#text"?: string; size?: string }> }
    }>(`${base}/?${params.toString()}`)
    const u = data.user
    if (!u) throw new Error("Failed to verify Last.fm session")
    const largeImg = u.image?.find((i) => i.size === "large" || i.size === "extralarge")?.["#text"] ?? null
    return {
      externalId: u.name,
      externalUsername: u.name,
      externalDisplayName: u.realname || u.name,
      externalAvatarUrl: largeImg || null,
      externalUrl: u.url ?? `https://www.last.fm/user/${u.name}`,
    }
  },
}
