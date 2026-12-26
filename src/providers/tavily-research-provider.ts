import { createHash } from "node:crypto";
import { CapabilityExecutionError } from "../core/capability-errors.js";
import type { ResearchProvider, ResearchRequest, ResearchProviderResult, ResearchSource } from "../intelligence/research-specialist.js";

const TAVILY_SEARCH_URL = "https://api.tavily.com/search";

export interface TavilyResearchProviderOptions {
  /** Host-owned Tavily API key. Never place this value in capability input or output. */
  apiKey: string;
  /** Trusted conversion from one Tavily usage credit to USD microdollars. */
  costPerCreditMicros: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface TavilySearchResult {
  title?: unknown;
  url?: unknown;
  content?: unknown;
  published_date?: unknown;
}

interface TavilySearchResponse {
  results?: unknown;
  usage?: unknown;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseRetryAfter(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(900_000, Math.ceil(seconds * 1000));
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(900_000, Math.max(0, date - Date.now())) : 0;
}

function sourceId(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

function isValidPublishedDate(value: unknown): value is string {
  return nonEmptyString(value) && Number.isFinite(Date.parse(value));
}

/**
 * Tavily Search adapter for the host-owned ResearchProvider boundary.
 *
 * Search result content is retained as attributed source excerpts. This adapter
 * does not claim that snippets are full-document retrieval or independent
 * verification, and it deliberately does not synthesize unsupported claims.
 */
export class TavilyResearchProvider implements ResearchProvider {
  readonly providerId = "tavily";
  private readonly apiKey: string;
  private readonly costPerCreditMicros: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: TavilyResearchProviderOptions) {
    if (!nonEmptyString(options?.apiKey)) throw new Error("Tavily apiKey is required.");
    if (!Number.isSafeInteger(options.costPerCreditMicros) || options.costPerCreditMicros < 0) {
      throw new Error("Tavily costPerCreditMicros must be a non-negative safe integer.");
    }
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
      throw new Error("Tavily timeoutMs must be between 1 and 120000.");
    }
    this.apiKey = options.apiKey;
    this.costPerCreditMicros = options.costPerCreditMicros;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async research(
    request: ResearchRequest,
    context: { idempotencyKey: string; signal?: AbortSignal },
  ): Promise<ResearchProviderResult> {
    if (context.signal?.aborted) {
      throw new CapabilityExecutionError("Tavily research was cancelled before dispatch.", {
        category: "unknown",
      });
    }

    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort(context.signal?.reason);
    context.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Tavily request timed out."));
    }, this.timeoutMs);

    const maxSources = request.maxSources ?? 10;
    const sourcesByUrl = new Map<string, ResearchSource>();
    const findings: ResearchProviderResult["findings"] = [];
    const unansweredQuestions: string[] = [];
    const limitations = [
      "Findings quote or closely summarize Tavily search-result excerpts; linked pages were not independently opened or verified.",
      "Search snippets may omit context or reflect stale page content. Treat them as leads, not proof.",
      "This adapter performs retrieval only; it does not generate an independent market synthesis.",
    ];
    let totalCredits = 0;
    let allUsageReported = true;

    try {
      for (const question of request.questions) {
        if (controller.signal.aborted) {
          throw new CapabilityExecutionError(
            timedOut ? "Tavily research exceeded its configured timeout." : "Tavily research was cancelled.",
            { category: "unknown" },
          );
        }
        const remaining = maxSources - sourcesByUrl.size;
        if (remaining <= 0) {
          unansweredQuestions.push(question);
          continue;
        }

        const queryParts = [request.query, question];
        if (request.geography) queryParts.push(request.geography);
        if (request.targetCustomer) queryParts.push(request.targetCustomer);
        const query = queryParts.join(" ").slice(0, 600);
        const body: Record<string, unknown> = {
          query,
          search_depth: "basic",
          max_results: Math.min(20, remaining),
          include_answer: false,
          include_raw_content: false,
          include_usage: true,
          ...(request.sourceDomains ? { include_domains: request.sourceDomains } : {}),
        };

        let response: Response;
        try {
          response = await this.fetchImpl(TAVILY_SEARCH_URL, {
            method: "POST",
            headers: {
              authorization: `Bearer ${this.apiKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } catch (error) {
          if (timedOut) {
            throw new CapabilityExecutionError("Tavily request timed out.", {
              category: "unknown",
            });
          }
          if (controller.signal.aborted) {
            throw new CapabilityExecutionError("Tavily request was cancelled.", {
              category: "unknown",
            });
          }
          // Do not propagate raw transport errors: custom fetch implementations may
          // include request headers (and therefore the provider key) in their message.
          throw new CapabilityExecutionError("Tavily transport failed; provider outcome is unknown.", {
            category: "unknown",
          });
        }

        if (!response.ok) {
          const status = response.status;
          if (status === 401 || status === 403) {
            throw new CapabilityExecutionError("Tavily rejected the configured credentials or account access.", {
              category: "configuration",
            });
          }
          if (status === 429) {
            throw new CapabilityExecutionError("Tavily rate limit reached.", {
              category: "rate_limited",
              retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
            });
          }
          if (status >= 500 || status === 408) {
            throw new CapabilityExecutionError(`Tavily service returned HTTP ${status}.`, {
              category: "transient",
            });
          }
          if (status >= 400) {
            throw new CapabilityExecutionError(`Tavily rejected the search request (HTTP ${status}).`, {
              category: "permanent",
            });
          }
          throw new Error(`Unexpected Tavily HTTP response: ${status}.`);
        }

        let payload: TavilySearchResponse;
        try {
          payload = await response.json() as TavilySearchResponse;
        } catch (error) {
          throw new CapabilityExecutionError("Tavily returned invalid JSON.", {
            category: "permanent",
            cause: error,
          });
        }
        if (!payload || !Array.isArray(payload.results)) {
          throw new CapabilityExecutionError("Tavily response did not contain a results array.", {
            category: "permanent",
          });
        }

        const usage = payload.usage;
        const credits = usage && typeof usage === "object"
          ? (usage as Record<string, unknown>).credits
          : undefined;
        if (typeof credits === "number" && Number.isSafeInteger(credits) && credits >= 0) {
          totalCredits += credits;
        } else {
          allUsageReported = false;
        }

        const supportingSourceIds: string[] = [];
        for (const raw of payload.results as TavilySearchResult[]) {
          if (sourcesByUrl.size >= maxSources) break;
          if (!raw || !nonEmptyString(raw.title) || !nonEmptyString(raw.url) || raw.url.length > 2048 || !nonEmptyString(raw.content)) continue;
          let parsedUrl: URL;
          try { parsedUrl = new URL(raw.url); } catch { continue; }
          if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password) continue;
          const domain = parsedUrl.hostname.toLowerCase();
          if (request.sourceDomains && !request.sourceDomains.includes(domain)) continue;
          const normalizedUrl = parsedUrl.toString();
          let source = sourcesByUrl.get(normalizedUrl);
          if (!source) {
            source = {
              id: sourceId(normalizedUrl),
              title: raw.title.trim().slice(0, 500),
              url: normalizedUrl.slice(0, 2048),
              domain,
              ...(isValidPublishedDate(raw.published_date)
                ? { publishedAt: new Date(raw.published_date).toISOString() }
                : {}),
              retrievedAt: new Date().toISOString(),
              excerpt: raw.content.trim().slice(0, 5000),
            };
            sourcesByUrl.set(normalizedUrl, source);
          }
          if (!supportingSourceIds.includes(source.id)) supportingSourceIds.push(source.id);
        }

        if (supportingSourceIds.length) {
          const excerpts = supportingSourceIds
            .map((id) => [...sourcesByUrl.values()].find((source) => source.id === id)?.excerpt)
            .filter((excerpt): excerpt is string => Boolean(excerpt));
          findings.push({
            question,
            claim: excerpts.map((excerpt) => `Source excerpt: ${excerpt}`).join("\n\n").slice(0, 4000),
            supportingSourceIds,
          });
        } else {
          unansweredQuestions.push(question);
        }
      }
    } finally {
      clearTimeout(timeout);
      context.signal?.removeEventListener("abort", onAbort);
    }

    const usageCost = totalCredits * this.costPerCreditMicros;
    if (!Number.isSafeInteger(usageCost)) {
      throw new CapabilityExecutionError("Tavily usage cost exceeds the supported integer range.", {
        category: "permanent",
      });
    }

    const sources = [...sourcesByUrl.values()];
    return {
      summary: sources.length
        ? `Retrieved ${sources.length} distinct source excerpts for ${findings.length} of ${request.questions.length} research questions.`
        : "No usable HTTPS source excerpts were returned for the requested research questions.",
      findings,
      sources,
      unansweredQuestions,
      limitations,
      completedAt: new Date().toISOString(),
      ...(allUsageReported ? {
        usage: {
          costMicros: usageCost,
          units: [{ unit: "tavily_api_credits", quantity: totalCredits }],
        },
      } : {}),
    };
  }
}
