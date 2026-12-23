import { anilistAdapter } from "./providers/anilist"
import { bangumiAdapter } from "./providers/bangumi"
import { discordAdapter } from "./providers/discord"
import { hikkaAdapter } from "./providers/hikka"
import { lastfmAdapter } from "./providers/lastfm"
import { malAdapter } from "./providers/mal"
import { mangabakaAdapter } from "./providers/mangabaka"
import { mangaupdatesAdapter } from "./providers/mangaupdates"
import { radarrAdapter } from "./providers/radarr"
import { simklAdapter } from "./providers/simkl"
import { sonarrAdapter } from "./providers/sonarr"
import { traktAdapter } from "./providers/trakt"
import type { ConnectionAdapter } from "./types"

export const CONNECTION_ADAPTERS: readonly ConnectionAdapter[] = [
  anilistAdapter,
  malAdapter,
  traktAdapter,
  simklAdapter,
  hikkaAdapter,
  mangabakaAdapter,
  bangumiAdapter,
  mangaupdatesAdapter,
  discordAdapter,
  lastfmAdapter,
  sonarrAdapter,
  radarrAdapter,
]

export const CONNECTION_REGISTRY = new Map<string, ConnectionAdapter>(
  CONNECTION_ADAPTERS.map((adapter) => [adapter.id.toLowerCase(), adapter])
)

export function getConnectionAdapter(providerId: string): ConnectionAdapter | undefined {
  return CONNECTION_REGISTRY.get(providerId.toLowerCase())
}

export function listConnectionAdapters(): ConnectionAdapter[] {
  return [...CONNECTION_ADAPTERS]
}
