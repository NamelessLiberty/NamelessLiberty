import type { ConnectionAdapter } from "../types"
import { fetchJson } from "./oauth-helper"

export const sonarrAdapter: ConnectionAdapter = {
  id: "sonarr",
  name: "Sonarr",
  category: "media",
  description: "Connect your Sonarr instance via API URL and API key.",
  authType: "apiKey",
  defaultApiUrl: "http://sonarr:8989",
  supportsCustomApiUrl: true,
  credentialFields: [
    { key: "apiKey", label: "API Key", placeholder: "Sonarr X-Api-Key", secret: true, required: true },
  ],
  settingsSchema: [
    { key: "autoRequestMissing", label: "Allow media requests", type: "boolean", defaultValue: false },
  ],
  async fetchProfile(credentials, apiUrl) {
    const base = apiUrl.replace(/\/$/, "")
    const status = await fetchJson<{ instanceName?: string; version?: string; appName?: string }>(
      `${base}/api/v3/system/status`,
      { headers: { "x-api-key": credentials.apiKey ?? "" } }
    )
    const name = status.instanceName || "Sonarr"
    return {
      externalId: base,
      externalUsername: name,
      externalDisplayName: `${name}${status.version ? ` (v${status.version})` : ""}`,
      externalUrl: base,
      metadata: { version: status.version, appName: status.appName },
    }
  },
}
