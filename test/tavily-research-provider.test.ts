import { describe, expect, it, vi } from "vitest";
import { CapabilityExecutionError } from "../src/core/capability-errors.js";
import { TavilyResearchProvider } from "../src/providers/tavily-research-provider.js";

const request = {
  query: "Premium home services market",
  questions: ["Who are the leading providers in Hyderabad?"],
  geography: "Hyderabad, India",
  targetCustomer: "premium households",
  sourceDomains: ["example.com"],
  maxSources: 5,
};

function response(body: unknown, status = 200, headers?: HeadersInit): Response {
  const init: ResponseInit = { status };
  if (headers !== undefined) init.headers = headers;
  return new Response(JSON.stringify(body), init);
}

describe("TavilyResearchProvider", () => {
  it("uses host credentials and returns bounded, source-linked search excerpts", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return response({
        results: [{
          title: "Example market report",
          url: "https://example.com/report",
          content: "The report describes premium home service demand.",
          published_date: "2026-01-02",
        }],
        usage: { credits: 1 },
      });
    });
    const provider = new TavilyResearchProvider({
      apiKey: "secret-test-key",
      costPerCreditMicros: 250_000,
      fetch: fetchMock as typeof fetch,
    });

    const result = await provider.research(request, {
      idempotencyKey: "run-1:step-1",
    });

    expect(capturedUrl).toBe("https://api.tavily.com/search");
    expect(capturedInit?.method).toBe("POST");
    expect(new Headers(capturedInit?.headers).get("authorization")).toBe("Bearer secret-test-key");
    expect(JSON.parse(String(capturedInit?.body))).toMatchObject({
      query: "Premium home services market Who are the leading providers in Hyderabad? Hyderabad, India premium households",
      search_depth: "basic",
      max_results: 5,
      include_domains: ["example.com"],
      include_answer: false,
      include_raw_content: false,
      include_usage: true,
    });
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]).toMatchObject({
      title: "Example market report",
      domain: "example.com",
      publishedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(result.findings[0]?.supportingSourceIds).toEqual([result.sources[0]?.id]);
    expect(result.unansweredQuestions).toEqual([]);
    expect(result.usage).toEqual({ costMicros: 250_000, units: [{ unit: "tavily_api_credits", quantity: 1 }] });
    expect(JSON.stringify(result)).not.toContain("secret-test-key");
  });

  it("marks a question unanswered when the provider has no usable HTTPS results", async () => {
    const provider = new TavilyResearchProvider({
      apiKey: "secret",
      costPerCreditMicros: 100,
      fetch: (async () => response({
        results: [
          { title: "Insecure", url: "http://example.com", content: "Not accepted." },
          { title: "Wrong host", url: "https://other.example/report", content: "Not allowed." },
        ],
        usage: { credits: 1 },
      })) as typeof fetch,
    });

    const result = await provider.research(request, { idempotencyKey: "key" });
    expect(result.sources).toEqual([]);
    expect(result.findings).toEqual([]);
    expect(result.unansweredQuestions).toEqual(request.questions);
  });

  it("maps provider rate limiting and preserves Retry-After", async () => {
    const provider = new TavilyResearchProvider({
      apiKey: "secret",
      costPerCreditMicros: 100,
      fetch: (async () => response({}, 429, { "retry-after": "3" })) as typeof fetch,
    });

    await expect(provider.research(request, { idempotencyKey: "key" }))
      .rejects.toMatchObject({
        name: "CapabilityExecutionError",
        category: "rate_limited",
        retryAfterMs: 3000,
      });
  });

  it("maps invalid credentials without exposing the key", async () => {
    const provider = new TavilyResearchProvider({
      apiKey: "secret-test-key",
      costPerCreditMicros: 100,
      fetch: (async () => response({}, 401)) as typeof fetch,
    });

    let thrown: unknown;
    try {
      await provider.research(request, { idempotencyKey: "key" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CapabilityExecutionError);
    expect(thrown).toMatchObject({ category: "configuration" });
    expect(String(thrown)).not.toContain("secret-test-key");
  });

  it("forwards cancellation to the active HTTP request", async () => {
    let receivedSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      receivedSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const controller = new AbortController();
    const provider = new TavilyResearchProvider({
      apiKey: "secret",
      costPerCreditMicros: 100,
      timeoutMs: 10_000,
      fetch: fetchMock as typeof fetch,
    });

    const pending = provider.research(request, {
      idempotencyKey: "key",
      signal: controller.signal,
    });
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ category: "unknown" });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("rejects missing credentials and invalid cost configuration", () => {
    expect(() => new TavilyResearchProvider({
      apiKey: " ",
      costPerCreditMicros: 100,
    })).toThrow("apiKey is required");
    expect(() => new TavilyResearchProvider({
      apiKey: "secret",
      costPerCreditMicros: -1,
    })).toThrow("costPerCreditMicros");
  });
});
