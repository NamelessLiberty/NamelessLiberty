export interface EnvFieldBase<T> {
    /** Override the environment variable name (defaults to the schema object key). */
    readonly key?: string
    /** Require a non-empty value. Fails fast during validation when missing. */
    readonly required?: boolean
    /** Explicitly mark the field as optional (returns `T | undefined` when unset). */
    readonly optional?: boolean
    /** Fallback value used when the environment variable is unset or empty. */
    readonly default?: T
    /** Custom validator returning an error message string when invalid. */
    readonly validate?: (value: T) => string | boolean | void
    /** Optional human-readable description for error messages. */
    readonly description?: string
}

export interface EnvFieldSpec<T = unknown, Out = T> {
    readonly [ENV_FIELD_SYMBOL]: true
    readonly "~out": Out
    readonly key?: string
    readonly required: boolean
    readonly hasDefault: boolean
    readonly defaultValue?: T
    readonly description?: string
    parse(raw: string, envKey: string): { ok: true; value: T } | { ok: false; error: string }
    validate?: (value: T) => string | boolean | void
}

export interface CreateEnvOptions<
    Schema extends Record<string, EnvFieldSpec<any, any>> = Record<string, EnvFieldSpec<any, any>>,
    Extended extends Record<string, unknown> = {},
> {
    /** Environment source object. Defaults to `Bun.env`. */
    readonly source?: Record<string, string | undefined>
    /** When true (e.g. `inAotBuild()`), skips throwing on missing/invalid variables. */
    readonly skipValidation?: boolean
    /**
     * Declare additional env fields or derived values that reference already-parsed
     * fields from the main schema (e.g. reusing `PORT` in `ELYSIA_URL`'s default).
     */
    readonly extend?: (env: InferEnv<Schema>) => Extended
}

const ENV_FIELD_SYMBOL = Symbol.for("namelessliberty.env.field")

function isEnvFieldSpec(value: unknown): value is EnvFieldSpec<any, any> {
    return (
        typeof value === "object" &&
        value !== null &&
        ENV_FIELD_SYMBOL in value
    )
}

type InferFieldOutput<S> = S extends EnvFieldSpec<any, infer Out> ? Out : S

export type InferEnv<Schema extends Record<string, any>> = {
    readonly [K in keyof Schema]: InferFieldOutput<Schema[K]>
}

export interface EnvStringOptions<
    Choices extends readonly string[] | undefined = undefined,
> extends EnvFieldBase<Choices extends readonly string[] ? Choices[number] : string> {
    readonly trim?: boolean
    readonly minLength?: number
    readonly maxLength?: number
    readonly pattern?: RegExp
    readonly choices?: Choices
}

type ChoiceOrString<Choices extends readonly string[] | undefined> =
    Choices extends readonly string[] ? Choices[number] : string

export function envString<const Choices extends readonly string[]>(
    options: EnvStringOptions<Choices> & { required: true },
): EnvFieldSpec<Choices[number], Choices[number]>
export function envString<const Choices extends readonly string[]>(
    options: EnvStringOptions<Choices> & { default: Choices[number] },
): EnvFieldSpec<Choices[number], Choices[number]>
export function envString<const Choices extends readonly string[]>(
    options: EnvStringOptions<Choices>,
): EnvFieldSpec<Choices[number], Choices[number] | undefined>
export function envString(
    options: EnvStringOptions<undefined> & { required: true },
): EnvFieldSpec<string, string>
export function envString(
    options: EnvStringOptions<undefined> & { default: string },
): EnvFieldSpec<string, string>
export function envString(
    options?: EnvStringOptions<undefined>,
): EnvFieldSpec<string, string | undefined>
export function envString<const Choices extends readonly string[] | undefined = undefined>(
    options: EnvStringOptions<Choices> = {},
): EnvFieldSpec<ChoiceOrString<Choices>, ChoiceOrString<Choices> | undefined> {
    const trim = options.trim ?? true
    return {
        [ENV_FIELD_SYMBOL]: true,
        "~out": undefined as ChoiceOrString<Choices> | undefined,
        key: options.key,
        required: options.required === true,
        hasDefault: options.default !== undefined,
        defaultValue: options.default,
        description: options.description,
        validate: options.validate,
        parse(raw) {
            const value = trim ? raw.trim() : raw
            if (options.minLength !== undefined && value.length < options.minLength) {
                return { ok: false, error: `must be at least ${options.minLength} characters` }
            }
            if (options.maxLength !== undefined && value.length > options.maxLength) {
                return { ok: false, error: `must be at most ${options.maxLength} characters` }
            }
            if (options.pattern && !options.pattern.test(value)) {
                return { ok: false, error: `does not match pattern ${options.pattern}` }
            }
            if (options.choices && !options.choices.includes(value)) {
                return {
                    ok: false,
                    error: `must be one of: ${options.choices.join(", ")} (received "${value}")`,
                }
            }
            return { ok: true, value: value as ChoiceOrString<Choices> }
        },
    }
}

export interface EnvNumberOptions extends EnvFieldBase<number> {
    readonly int?: boolean
    readonly min?: number
    readonly max?: number
}

export function envNumber(
    options: EnvNumberOptions & { required: true },
): EnvFieldSpec<number, number>
export function envNumber(
    options: EnvNumberOptions & { default: number },
): EnvFieldSpec<number, number>
export function envNumber(options?: EnvNumberOptions): EnvFieldSpec<number, number | undefined>
export function envNumber(options: EnvNumberOptions = {}): EnvFieldSpec<number, number | undefined> {
    return {
        [ENV_FIELD_SYMBOL]: true,
        "~out": undefined,
        key: options.key,
        required: options.required === true,
        hasDefault: options.default !== undefined,
        defaultValue: options.default,
        description: options.description,
        validate: options.validate,
        parse(raw) {
            const value = Number(raw.trim())
            if (!Number.isFinite(value)) {
                return { ok: false, error: `expected a valid number (received "${raw}")` }
            }
            if (options.int && !Number.isInteger(value)) {
                return { ok: false, error: `expected an integer (received "${raw}")` }
            }
            if (options.min !== undefined && value < options.min) {
                return { ok: false, error: `must be >= ${options.min} (received ${value})` }
            }
            if (options.max !== undefined && value > options.max) {
                return { ok: false, error: `must be <= ${options.max} (received ${value})` }
            }
            return { ok: true, value }
        },
    }
}

const TRUE_VALUES = new Set(["true", "1", "yes", "on"])
const FALSE_VALUES = new Set(["false", "0", "no", "off"])

export interface EnvBoolOptions extends EnvFieldBase<boolean> {}

export function envBool(options: EnvBoolOptions & { required: true }): EnvFieldSpec<boolean, boolean>
export function envBool(options: EnvBoolOptions & { default: boolean }): EnvFieldSpec<boolean, boolean>
export function envBool(options?: EnvBoolOptions): EnvFieldSpec<boolean, boolean | undefined>
export function envBool(options: EnvBoolOptions = {}): EnvFieldSpec<boolean, boolean | undefined> {
    return {
        [ENV_FIELD_SYMBOL]: true,
        "~out": undefined,
        key: options.key,
        required: options.required === true,
        hasDefault: options.default !== undefined,
        defaultValue: options.default,
        description: options.description,
        validate: options.validate,
        parse(raw) {
            const normalized = raw.trim().toLowerCase()
            if (TRUE_VALUES.has(normalized)) return { ok: true, value: true }
            if (FALSE_VALUES.has(normalized)) return { ok: true, value: false }
            return {
                ok: false,
                error: `expected boolean (true/false/1/0/yes/no/on/off, received "${raw}")`,
            }
        },
    }
}

export interface EnvUrlOptions extends EnvFieldBase<string> {
    readonly protocols?: readonly string[]
}

export function envUrl(options: EnvUrlOptions & { required: true }): EnvFieldSpec<string, string>
export function envUrl(options: EnvUrlOptions & { default: string }): EnvFieldSpec<string, string>
export function envUrl(options?: EnvUrlOptions): EnvFieldSpec<string, string | undefined>
export function envUrl(options: EnvUrlOptions = {}): EnvFieldSpec<string, string | undefined> {
    const allowedProtocols = options.protocols ?? ["http:", "https:"]
    return {
        [ENV_FIELD_SYMBOL]: true,
        "~out": undefined,
        key: options.key,
        required: options.required === true,
        hasDefault: options.default !== undefined,
        defaultValue: options.default,
        description: options.description,
        validate: options.validate,
        parse(raw) {
            const trimmed = raw.trim()
            try {
                const parsed = new URL(trimmed)
                if (allowedProtocols.length > 0 && !allowedProtocols.includes(parsed.protocol)) {
                    return {
                        ok: false,
                        error: `protocol must be one of ${allowedProtocols.join(", ")} (received "${parsed.protocol}")`,
                    }
                }
                return { ok: true, value: trimmed }
            } catch {
                return { ok: false, error: `expected a valid URL (received "${raw}")` }
            }
        },
    }
}

export interface EnvListOptions extends EnvFieldBase<readonly string[]> {
    readonly separator?: string
    readonly trim?: boolean
    readonly filterEmpty?: boolean
}

export function envList(
    options: EnvListOptions & { required: true },
): EnvFieldSpec<string[], string[]>
export function envList(
    options: EnvListOptions & { default: readonly string[] },
): EnvFieldSpec<string[], string[]>
export function envList(options?: EnvListOptions): EnvFieldSpec<string[], string[] | undefined>
export function envList(
    options: EnvListOptions = {},
): EnvFieldSpec<string[], string[] | undefined> {
    const separator = options.separator ?? ","
    const trim = options.trim ?? true
    const filterEmpty = options.filterEmpty ?? true
    return {
        [ENV_FIELD_SYMBOL]: true,
        "~out": undefined,
        key: options.key,
        required: options.required === true,
        hasDefault: options.default !== undefined,
        defaultValue: options.default ? [...options.default] : undefined,
        description: options.description,
        validate: options.validate,
        parse(raw) {
            let items = raw.split(separator)
            if (trim) items = items.map((s) => s.trim())
            if (filterEmpty) items = items.filter((s) => s.length > 0)
            return { ok: true, value: items }
        },
    }
}

export interface EnvCustomOptions<T> extends EnvFieldBase<T> {
    readonly parse: (raw: string) => T | undefined
}

export function envCustom<T>(
    options: EnvCustomOptions<T> & { required: true },
): EnvFieldSpec<T, T>
export function envCustom<T>(
    options: EnvCustomOptions<T> & { default: T },
): EnvFieldSpec<T, T>
export function envCustom<T>(options: EnvCustomOptions<T>): EnvFieldSpec<T, T | undefined>
export function envCustom<T>(options: EnvCustomOptions<T>): EnvFieldSpec<T, T | undefined> {
    return {
        [ENV_FIELD_SYMBOL]: true,
        "~out": undefined,
        key: options.key,
        required: options.required === true,
        hasDefault: options.default !== undefined,
        defaultValue: options.default,
        description: options.description,
        validate: options.validate,
        parse(raw) {
            try {
                const value = options.parse(raw)
                if (value === undefined) {
                    return { ok: false, error: `invalid value "${raw}"` }
                }
                return { ok: true, value }
            } catch (err) {
                return {
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                }
            }
        },
    }
}

function resolveField(
    prop: string,
    spec: EnvFieldSpec<any, any>,
    source: Record<string, string | undefined>,
    skipValidation: boolean,
    errors: string[],
    result: Record<string, unknown>,
): void {
    const envKey = spec.key ?? prop
    const raw = source[envKey]
    const isEmpty = raw === undefined || raw.trim() === ""

    if (isEmpty) {
        if (spec.hasDefault) {
            result[prop] = spec.defaultValue
        } else if (spec.required && !skipValidation) {
            const suffix = spec.description ? ` (${spec.description})` : ""
            errors.push(`  - ${envKey}: is required${suffix}`)
        } else {
            result[prop] = undefined
        }
        return
    }

    const parsed = spec.parse(raw, envKey)
    if (!parsed.ok) {
        if (!skipValidation) {
            errors.push(`  - ${envKey}: ${parsed.error}`)
        }
        result[prop] = spec.hasDefault ? spec.defaultValue : undefined
        return
    }

    if (spec.validate && !skipValidation) {
        const check = spec.validate(parsed.value)
        if (typeof check === "string") {
            errors.push(`  - ${envKey}: ${check}`)
            return
        }
        if (check === false) {
            errors.push(`  - ${envKey}: failed validation (received "${raw}")`)
            return
        }
    }

    result[prop] = parsed.value
}

/**
 * Validates and parses a declarative environment schema into a frozen, strictly typed object.
 * Supports `options.extend(env)` to reuse already-declared values in defaults or derived fields.
 * Reports all missing/invalid fields together in a single startup error.
 */
export function createEnv<
    const Schema extends Record<string, EnvFieldSpec<any, any>>,
    const Extended extends Record<string, unknown> = {},
>(
    schema: Schema,
    options: CreateEnvOptions<Schema, Extended> = {},
): Readonly<InferEnv<Schema> & InferEnv<Extended>> {
    const source = options.source ?? Bun.env
    const skipValidation = options.skipValidation === true
    const errors: string[] = []
    const result: Record<string, unknown> = {}

    for (const [prop, spec] of Object.entries(schema)) {
        resolveField(prop, spec, source, skipValidation, errors, result)
    }

    if (options.extend) {
        const extended = options.extend(result as InferEnv<Schema>)
        for (const [prop, entry] of Object.entries(extended)) {
            if (isEnvFieldSpec(entry)) {
                resolveField(prop, entry, source, skipValidation, errors, result)
            } else {
                result[prop] = entry
            }
        }
    }

    if (errors.length > 0) {
        throw new Error(`Invalid environment configuration:\n${errors.join("\n")}`)
    }

    return Object.freeze(result) as Readonly<InferEnv<Schema> & InferEnv<Extended>>
}

export interface BaseEnvDefaults {
    readonly id: string
    readonly elysiaPort: number
    readonly nextPort: number
    readonly discoveryPortRangeParser: (raw: string) => readonly [number, number] | false | undefined
    readonly seedsListParser: (raw: string) => string[] | undefined
    readonly udpPortParser: (raw: string) => number | false | undefined
    readonly oidcIssuerUsesSelfPort?: boolean
}

/**
 * Returns the standard NamelessLiberty Elysia environment schema fields shared across apps.
 */
export function createBaseEnvSchema(defaults: BaseEnvDefaults) {
    return {
        NODE_ENV: envString({
            choices: ["development", "production", "test"] as const,
            default: "development",
        }),
        BUN_ENV: envString({
            choices: ["development", "production", "test"] as const,
            optional: true,
        }),
        PORT: envNumber({
            key: "ELYSIA_PORT",
            default: defaults.elysiaPort,
            int: true,
            min: 1,
            max: 65_535,
        }),
        NEXT_URL: envUrl({ default: `http://localhost:${defaults.nextPort}` }),
        BASE_DOMAIN: envString({ default: "localhost" }),
        DATABASE_URL: envString({ optional: true }),
        REDIS_URL: envString({ optional: true }),
        INTERNAL_SERVICE_SECRET: envString({
            required: true,
            description: "Shared HMAC secret for peer discovery and proxying",
        }),
        S3_URL: envUrl({ optional: true }),
        S3_REGION: envString({ default: "us-east-1" }),
        S3_ACCESS_KEY: envString({ optional: true }),
        S3_SECRET_KEY: envString({ optional: true }),
        S3_BUCKET: envString({ default: `${defaults.id}-assets` }),
        DISCOVERY_URL: envUrl({ optional: true }),
        DISCOVERY_DNS: envString({ optional: true }),
        DISCOVERY_SEEDS: envCustom({
            parse: defaults.seedsListParser,
            default: [] as string[],
        }),
        DISCOVERY_DEV_PORTS: envCustom({
            parse: defaults.discoveryPortRangeParser,
            optional: true,
        }),
        DISCOVERY_UDP_PORT: envCustom({
            parse: defaults.udpPortParser,
            optional: true,
        }),
        DISCOVERY_AUTO_SYNC_TYPES: envBool({ default: false }),
        OTEL_EXPORTER_OTLP_ENDPOINT: envUrl({ optional: true }),
    }
}

export interface CreateBaseEnvOptions<
    Extra extends Record<string, EnvFieldSpec<any, any>> = {},
> extends BaseEnvDefaults {
    readonly extra?: Extra
    readonly skipValidation?: boolean
    readonly source?: Record<string, string | undefined>
}

/**
 * Convenience wrapper around `createEnv` that includes all standard NamelessLiberty
 * Elysia env fields and derived defaults (`ELYSIA_URL`, `OIDC_ISSUER`, `MODE`).
 */
export function createBaseEnv<
    const Extra extends Record<string, EnvFieldSpec<any, any>> = {},
>(options: CreateBaseEnvOptions<Extra>) {
    const base = createBaseEnvSchema(options)
    const schema = {
        ...base,
        ...(options.extra ?? ({} as Extra)),
    }
    return createEnv(schema, {
        source: options.source,
        skipValidation: options.skipValidation,
        extend: (e) => ({
            ELYSIA_URL: envUrl({ default: `http://localhost:${e.PORT}` }),
            OIDC_ISSUER: envUrl({
                default:
                    e.NODE_ENV === "production" && e.BASE_DOMAIN !== "localhost"
                        ? `https://eleuthia.${e.BASE_DOMAIN}`
                        : options.oidcIssuerUsesSelfPort
                          ? `http://localhost:${e.PORT}`
                          : "http://localhost:11000",
            }),
            MODE: envString({ default: e.BUN_ENV ?? e.NODE_ENV }),
        }),
    })
}
