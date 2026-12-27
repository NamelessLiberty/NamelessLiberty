import { HTTPError } from "elysia"

export interface HttpErrorOptions {
  detail?: string
  headers?: Record<string, string>
  extensions?: Record<string, unknown>
  cause?: unknown
}

/** Create a custom `HTTPError` class for a status code that returns an RFC 9457 problem document. */
export function createHttpError<const Code extends string, const Status extends number>(
  code: Code,
  status: Status,
  defaultDetail?: string
) {
  return class extends HTTPError.id(code, status) {
    override readonly detail?: string
    override readonly headers?: Record<string, string>
    private readonly extensions?: Record<string, unknown>

    constructor(detailOrOptions?: string | HttpErrorOptions, options?: HttpErrorOptions) {
      const opts = typeof detailOrOptions === "string" ? { ...options, detail: detailOrOptions } : detailOrOptions
      const detail = opts?.detail ?? defaultDetail
      super(detail, opts?.cause !== undefined ? { cause: opts.cause } : undefined)
      this.detail = detail
      this.headers = opts?.headers
      this.extensions = opts?.extensions
    }

    override extension() {
      return this.extensions ?? {}
    }
  }
}
