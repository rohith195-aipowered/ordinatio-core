/**
 * Adapter-declared failure semantics for capability providers.
 *
 * A category describes the likely remediation path; it does not prove whether
 * an external side effect occurred. The runtime therefore keeps an in-flight
 * receipt uncertain and never retries automatically.
 */
export type CapabilityFailureCategory =
  | "transient"
  | "permanent"
  | "rate_limited"
  | "concurrency_limited"
  | "configuration"
  | "unknown";

export interface CapabilityFailureClassification {
  category: CapabilityFailureCategory;
  retryable: boolean;
  retryAfterMs?: number;
}

export class CapabilityExecutionError extends Error {
  readonly category: CapabilityFailureCategory;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: { category: CapabilityFailureCategory; retryAfterMs?: number; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.name = "CapabilityExecutionError";
    this.category = options.category;

    if (options.category === "rate_limited") {
      const retryAfterMs = options.retryAfterMs;
      if (typeof retryAfterMs !== "number" || !Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0) {
        throw new Error("A rate-limited capability error requires a non-negative integer retryAfterMs.");
      }
      this.retryAfterMs = retryAfterMs;
    } else if (options.retryAfterMs !== undefined) {
      throw new Error("retryAfterMs is only valid for rate-limited capability errors.");
    }
  }
}

/**
 * Unknown provider exceptions remain unknown and non-retryable. Retryability is
 * advisory metadata only; it never authorizes the runtime to repeat a side effect.
 */
export function classifyCapabilityError(error: unknown): CapabilityFailureClassification {
  if (!(error instanceof CapabilityExecutionError)) {
    return { category: "unknown", retryable: false };
  }

  const retryable = error.category === "transient" || error.category === "rate_limited";
  return {
    category: error.category,
    retryable,
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  };
}
