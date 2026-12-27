import { createHttpError } from "./base"

export class BadRequestError extends createHttpError("BAD_REQUEST", 400, "Bad request") {}
export class UnauthorizedError extends createHttpError("UNAUTHORIZED", 401, "Unauthorized") {}
export class PaymentRequiredError extends createHttpError("PAYMENT_REQUIRED", 402, "Payment required") {}
export class ForbiddenError extends createHttpError("FORBIDDEN", 403, "Forbidden") {}
export class NotFoundError extends createHttpError("NOT_FOUND", 404, "Resource not found") {}
export class MethodNotAllowedError extends createHttpError("METHOD_NOT_ALLOWED", 405, "Method not allowed") {}
export class NotAcceptableError extends createHttpError("NOT_ACCEPTABLE", 406, "Not acceptable") {}
export class ProxyAuthenticationRequiredError extends createHttpError("PROXY_AUTHENTICATION_REQUIRED", 407, "Proxy authentication required") {}
export class RequestTimeoutError extends createHttpError("REQUEST_TIMEOUT", 408, "Request timeout") {}
export class ConflictError extends createHttpError("CONFLICT", 409, "Conflict") {}
export class GoneError extends createHttpError("GONE", 410, "Resource is no longer available") {}
export class LengthRequiredError extends createHttpError("LENGTH_REQUIRED", 411, "Length required") {}
export class PreconditionFailedError extends createHttpError("PRECONDITION_FAILED", 412, "Precondition failed") {}
export class PayloadTooLargeError extends createHttpError("PAYLOAD_TOO_LARGE", 413, "Payload too large") {}
export class UriTooLongError extends createHttpError("URI_TOO_LONG", 414, "URI too long") {}
export class UnsupportedMediaTypeError extends createHttpError("UNSUPPORTED_MEDIA_TYPE", 415, "Unsupported media type") {}
export class RangeNotSatisfiableError extends createHttpError("RANGE_NOT_SATISFIABLE", 416, "Range not satisfiable") {}
export class ExpectationFailedError extends createHttpError("EXPECTATION_FAILED", 417, "Expectation failed") {}
export class ImATeapotError extends createHttpError("IM_A_TEAPOT", 418, "I'm a teapot") {}
export class EnhanceYourCalmError extends createHttpError("ENHANCE_YOUR_CALM", 420, "Enhance your calm") {}
export class MisdirectedRequestError extends createHttpError("MISDIRECTED_REQUEST", 421, "Misdirected request") {}
export class UnprocessableContentError extends createHttpError("UNPROCESSABLE_CONTENT", 422, "Unprocessable content") {}
export const UnprocessableEntityError = UnprocessableContentError
export class LockedError extends createHttpError("LOCKED", 423, "Resource is locked") {}
export class FailedDependencyError extends createHttpError("FAILED_DEPENDENCY", 424, "Failed dependency") {}
export class TooEarlyError extends createHttpError("TOO_EARLY", 425, "Too early") {}
export class UpgradeRequiredError extends createHttpError("UPGRADE_REQUIRED", 426, "Upgrade required") {}
export class PreconditionRequiredError extends createHttpError("PRECONDITION_REQUIRED", 428, "Precondition required") {}
export class TooManyRequestsError extends createHttpError("TOO_MANY_REQUESTS", 429, "Too many requests") {}
export class RequestHeaderFieldsTooLargeError extends createHttpError("REQUEST_HEADER_FIELDS_TOO_LARGE", 431, "Request header fields too large") {}
export class UnavailableForLegalReasonsError extends createHttpError("UNAVAILABLE_FOR_LEGAL_REASONS", 451, "Unavailable for legal reasons") {}

export class InternalServerError extends createHttpError("INTERNAL_SERVER_ERROR", 500, "Internal server error") {}
export class NotImplementedError extends createHttpError("NOT_IMPLEMENTED", 501, "Not implemented") {}
export class BadGatewayError extends createHttpError("BAD_GATEWAY", 502, "Bad gateway") {}
export class ServiceUnavailableError extends createHttpError("SERVICE_UNAVAILABLE", 503, "Service unavailable") {}
export class GatewayTimeoutError extends createHttpError("GATEWAY_TIMEOUT", 504, "Gateway timeout") {}
export class HttpVersionNotSupportedError extends createHttpError("HTTP_VERSION_NOT_SUPPORTED", 505, "HTTP version not supported") {}
export class VariantAlsoNegotiatesError extends createHttpError("VARIANT_ALSO_NEGOTIATES", 506, "Variant also negotiates") {}
export class InsufficientStorageError extends createHttpError("INSUFFICIENT_STORAGE", 507, "Insufficient storage") {}
export class LoopDetectedError extends createHttpError("LOOP_DETECTED", 508, "Loop detected") {}
export class NotExtendedError extends createHttpError("NOT_EXTENDED", 510, "Not extended") {}
export class NetworkAuthenticationRequiredError extends createHttpError("NETWORK_AUTHENTICATION_REQUIRED", 511, "Network authentication required") {}

export const HttpErrors = {
  400: BadRequestError,
  401: UnauthorizedError,
  402: PaymentRequiredError,
  403: ForbiddenError,
  404: NotFoundError,
  405: MethodNotAllowedError,
  406: NotAcceptableError,
  407: ProxyAuthenticationRequiredError,
  408: RequestTimeoutError,
  409: ConflictError,
  410: GoneError,
  411: LengthRequiredError,
  412: PreconditionFailedError,
  413: PayloadTooLargeError,
  414: UriTooLongError,
  415: UnsupportedMediaTypeError,
  416: RangeNotSatisfiableError,
  417: ExpectationFailedError,
  418: ImATeapotError,
  420: EnhanceYourCalmError,
  421: MisdirectedRequestError,
  422: UnprocessableContentError,
  423: LockedError,
  424: FailedDependencyError,
  425: TooEarlyError,
  426: UpgradeRequiredError,
  428: PreconditionRequiredError,
  429: TooManyRequestsError,
  431: RequestHeaderFieldsTooLargeError,
  451: UnavailableForLegalReasonsError,
  500: InternalServerError,
  501: NotImplementedError,
  502: BadGatewayError,
  503: ServiceUnavailableError,
  504: GatewayTimeoutError,
  505: HttpVersionNotSupportedError,
  506: VariantAlsoNegotiatesError,
  507: InsufficientStorageError,
  508: LoopDetectedError,
  510: NotExtendedError,
  511: NetworkAuthenticationRequiredError,
} as const
