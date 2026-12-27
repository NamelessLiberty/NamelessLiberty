//readonly

// Parse a number from environment variable 
export function parseEnvNumber(key: string): number | undefined {
  const raw = Bun.env[key]
  if (raw === undefined || raw === "") {
    console.log(`Enviroment variable ${key} not set, skipping...`)
    return 
  }

  const parsed = Number(raw)
  const valid = Number.isFinite(parsed)

  if (!valid) {
    throw new Error(`Error parsing enviroment variable ${key} value ${raw} is not a valid number`)
  }
  return parsed 
}