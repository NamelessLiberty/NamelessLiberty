export interface SafeUserExternalLink {
  label: string
  url: string
}

export interface SafeUser {
  id: string
  username: string
  email: string | null
  totpEnabled: boolean
  emailMfaEnabled: boolean
  displayName: string | null
  pronouns: string | null
  status: string | null
  nameFont: string | null
  nameEffect: string | null
  aboutMe: string | null
  avatarUrl: string | null
  avatarFrame: string | null
  bannerUrl: string | null
  bannerFrame: string | null
  nameplate: string | null
  accentColor: string | null
  externalLinks: SafeUserExternalLink[]
  birthday: string | null
  country: string | null
  region: string | null
  timezone: string | null
  website: string | null
  pqePublicKey: string | null
  hasPqeKey: boolean
}

function asNullableString(val: unknown): string | null {
  return typeof val === "string" && val.length > 0 ? val : null
}

function normalizeLinks(raw: unknown): SafeUserExternalLink[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item): item is SafeUserExternalLink =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>).label === "string" &&
      typeof (item as Record<string, unknown>).url === "string"
  )
}

/**
 * Projects a full user record into a SafeUser, stripping sensitive fields
 * such as passwordHash, totpSecret, and backupCodes.
 */
export function toSafeUser(raw: Record<string, unknown>): SafeUser {
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    username: typeof raw.username === "string" ? raw.username : "",
    email: asNullableString(raw.email),
    totpEnabled: Boolean(raw.totpEnabled),
    emailMfaEnabled: Boolean(raw.emailMfaEnabled),
    displayName: asNullableString(raw.displayName),
    pronouns: asNullableString(raw.pronouns),
    status: asNullableString(raw.status),
    nameFont: asNullableString(raw.nameFont),
    nameEffect: asNullableString(raw.nameEffect),
    aboutMe: asNullableString(raw.aboutMe),
    avatarUrl: asNullableString(raw.avatarUrl),
    avatarFrame: asNullableString(raw.avatarFrame),
    bannerUrl: asNullableString(raw.bannerUrl),
    bannerFrame: asNullableString(raw.bannerFrame),
    nameplate: asNullableString(raw.nameplate),
    accentColor: asNullableString(raw.accentColor),
    externalLinks: normalizeLinks(raw.externalLinks),
    birthday: asNullableString(raw.birthday),
    country: asNullableString(raw.country),
    region: asNullableString(raw.region),
    timezone: asNullableString(raw.timezone),
    website: asNullableString(raw.website),
    pqePublicKey: asNullableString(raw.pqePublicKey),
    hasPqeKey: Boolean(asNullableString(raw.pqePublicKey) && asNullableString(raw.pqeEncryptedPrivateKey)),
  }
}
