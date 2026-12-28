import type { CapabilityRegistration, CapabilityValueSchema } from "../core/capability-registry.js";
import type { ResourceBudgetUsageUnit } from "../core/resource-budget.js";
import type { SpecialistDefinition } from "./specialist-catalogue.js";
import type { CapabilityUsage, ExecutionContext, UsageUnit } from "../core/types.js";
import { canonicalJson, cloneAndFreezeJson } from "../core/plan-validator.js";
import { assessResearchQuality } from "./research-quality.js";

export const RESEARCH_CAPABILITY_ID = "research.market_brief";
export const RESEARCH_CAPABILITY_VERSION = "1.1.0";

export interface ResearchRequest {
  query: string;
  questions: string[];
  geography?: string;
  targetCustomer?: string;
  sourceDomains?: string[];
  maxSources?: number;
}

export interface ResearchSource {
  id: string;
  title: string;
  url: string;
  domain: string;
  publishedAt?: string;
  retrievedAt: string;
  excerpt: string;
}

export interface ResearchFinding {
  question: string;
  claim: string;
  supportingSourceIds: string[];
}

export interface ResearchProviderResult {
  summary: string;
  findings: ResearchFinding[];
  sources: ResearchSource[];
  unansweredQuestions: string[];
  limitations: string[];
  completedAt: string;
  usage?: CapabilityUsage;
}

/**
 * Provider boundary for external research retrieval and synthesis.
 *
 * Provider adapters own their credentials, source access, request timeouts,
 * provider-specific error classification, and any provider-side idempotency.
 * Tenant and principal identifiers are intentionally not sent to the provider.
 */
export interface ResearchProvider {
  readonly providerId: string;
  research(
    request: ResearchRequest,
    context: { idempotencyKey: string; signal?: AbortSignal },
  ): Promise<ResearchProviderResult>;
}

export interface ResearchCapabilityOptions {
  /** Trusted upper bound charged when provider usage is absent. */
  maxCostMicros: number;
  /** Trusted per-invocation provider usage ceilings, enforced by Core budgets. */
  maxUsageUnits?: ResourceBudgetUsageUnit[];
  timeoutMs?: number;
  requiredPermissions?: string[];
}

export const RESEARCH_SPECIALIST_DEFINITION: SpecialistDefinition = cloneAndFreezeJson({
  id: "research",
  version: "1.1.0",
  domain: "research_and_strategy",
  description: "Researches a defined market question and returns source-linked findings, limitations, and unanswered questions.",
  capabilityBindings: [{
    capabilityId: RESEARCH_CAPABILITY_ID,
    capabilityVersion: RESEARCH_CAPABILITY_VERSION,
  }],
  executionMode: "runtime_capability" as const,
});

const requestSchema: CapabilityValueSchema = {
  type: "object",
  properties: {
    query: { type: "string", minLength: 5, maxLength: 500 },
    questions: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { type: "string", minLength: 5, maxLength: 500 },
    },
    geography: { type: "string", minLength: 1, maxLength: 200 },
    targetCustomer: { type: "string", minLength: 1, maxLength: 300 },
    sourceDomains: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: { type: "string", minLength: 3, maxLength: 253 },
    },
    maxSources: { type: "integer", minimum: 1, maximum: 20 },
  },
  required: ["query", "questions"],
  additionalProperties: false,
};

const sourceSchema: CapabilityValueSchema = {
  type: "object",
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128 },
    title: { type: "string", minLength: 1, maxLength: 500 },
    url: { type: "string", minLength: 9, maxLength: 2048 },
    domain: { type: "string", minLength: 3, maxLength: 253 },
    publishedAt: { type: "string", minLength: 1, maxLength: 64 },
    retrievedAt: { type: "string", minLength: 1, maxLength: 64 },
    excerpt: { type: "string", minLength: 1, maxLength: 5000 },
  },
  required: ["id", "title", "url", "domain", "retrievedAt", "excerpt"],
  additionalProperties: false,
};

const findingSchema: CapabilityValueSchema = {
  type: "object",
  properties: {
    question: { type: "string", minLength: 1, maxLength: 500 },
    claim: { type: "string", minLength: 1, maxLength: 4000 },
    supportingSourceIds: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
  required: ["question", "claim", "supportingSourceIds"],
  additionalProperties: false,
};

const outputSchema: CapabilityValueSchema = {
  type: "object",
  properties: {
    schemaVersion: { type: "integer", enum: [2] },
    providerId: { type: "string", minLength: 1, maxLength: 128 },
    query: { type: "string", minLength: 5, maxLength: 500 },
    summary: { type: "string", minLength: 1, maxLength: 4000 },
    findings: { type: "array", maxItems: 50, items: findingSchema },
    sources: { type: "array", maxItems: 20, items: sourceSchema },
    unansweredQuestions: {
      type: "array",
      maxItems: 10,
      items: { type: "string", minLength: 1, maxLength: 500 },
    },
    limitations: {
      type: "array",
      maxItems: 20,
      items: { type: "string", minLength: 1, maxLength: 1000 },
    },
    completedAt: { type: "string", minLength: 1, maxLength: 64 },
    quality: {
      type: "object",
      properties: {
        schemaVersion: { type: "integer", enum: [1] },
        evidenceCoverage: { type: "string", enum: ["broad", "partial", "thin"] },
        findingAssessments: { type: "array", maxItems: 50, items: {
          type: "object",
          properties: {
            question: { type: "string", minLength: 1, maxLength: 500 },
            supportingSourceCount: { type: "integer", minimum: 1, maximum: 20 },
            distinctDomainCount: { type: "integer", minimum: 1, maximum: 20 },
            corroboration: { type: "string", enum: ["cross_domain", "single_domain"] },
            freshness: { type: "string", enum: ["recent", "mixed", "dated", "undated"] },
          },
          required: ["question", "supportingSourceCount", "distinctDomainCount", "corroboration", "freshness"],
          additionalProperties: false,
        } },
        sourceCount: { type: "integer", minimum: 0, maximum: 20 },
        distinctDomainCount: { type: "integer", minimum: 0, maximum: 20 },
        crossDomainFindingCount: { type: "integer", minimum: 0, maximum: 50 },
        singleDomainFindingCount: { type: "integer", minimum: 0, maximum: 50 },
        unansweredQuestionCount: { type: "integer", minimum: 0, maximum: 10 },
        undatedSourceCount: { type: "integer", minimum: 0, maximum: 20 },
        staleSourceCount: { type: "integer", minimum: 0, maximum: 20 },
        caveats: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 1000 } },
        interpretation: { type: "string", minLength: 1, maxLength: 1000 },
      },
      required: ["schemaVersion", "evidenceCoverage", "findingAssessments", "sourceCount", "distinctDomainCount", "crossDomainFindingCount", "singleDomainFindingCount", "unansweredQuestionCount", "undatedSourceCount", "staleSourceCount", "caveats", "interpretation"],
      additionalProperties: false,
    },
  },
  required: [
    "schemaVersion", "providerId", "query", "summary", "findings",
    "sources", "unansweredQuestions", "limitations", "completedAt", "quality",
  ],
  additionalProperties: false,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${label} contains unsupported fields: ${unknown.join(", ")}.`);
}

function requireText(value: unknown, label: string, max: number, min = 1): asserts value is string {
  if (typeof value !== "string" || value.trim().length < min || value.length > max) {
    throw new Error(`${label} must be a non-empty string between ${min} and ${max} characters.`);
  }
}

function validateTimestamp(value: unknown, label: string): asserts value is string {
  requireText(value, label, 64);
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} must be a valid timestamp.`);
}

function validateRequest(value: unknown): ResearchRequest {
  if (!isPlainRecord(value)) throw new Error("Research request must be a plain object.");
  canonicalJson(value);
  exactKeys(value, ["query", "questions", "geography", "targetCustomer", "sourceDomains", "maxSources"], "Research request");
  requireText(value.query, "Research query", 500, 5);
  if (!Array.isArray(value.questions) || value.questions.length < 1 || value.questions.length > 10) {
    throw new Error("Research questions must contain between 1 and 10 items.");
  }
  const questions = value.questions.map((question, index) => {
    requireText(question, `Research question ${index}`, 500, 5);
    return question;
  });
  if (new Set(questions).size !== questions.length) throw new Error("Research questions must be unique.");
  if (value.geography !== undefined) requireText(value.geography, "Research geography", 200);
  if (value.targetCustomer !== undefined) requireText(value.targetCustomer, "Research targetCustomer", 300);
  let sourceDomains: string[] | undefined;
  if (value.sourceDomains !== undefined) {
    if (!Array.isArray(value.sourceDomains) || value.sourceDomains.length < 1 || value.sourceDomains.length > 20) {
      throw new Error("Research sourceDomains must contain between 1 and 20 domains.");
    }
    sourceDomains = value.sourceDomains.map((domain, index) => {
      requireText(domain, `Research sourceDomains[${index}]`, 253, 3);
      if (domain !== domain.trim().toLowerCase() || domain.includes("/") || domain.includes("@")) {
        throw new Error("Research source domains must be lowercase hostnames without paths or credentials.");
      }
      let parsed: URL;
      try { parsed = new URL(`https://${domain}`); } catch { throw new Error("Research source domain is invalid."); }
      if (parsed.hostname !== domain || parsed.pathname !== "/") throw new Error("Research source domain must be a hostname.");
      return domain;
    });
    if (new Set(sourceDomains).size !== sourceDomains.length) throw new Error("Research source domains must be unique.");
  }
  if (value.maxSources !== undefined &&
      (!Number.isSafeInteger(value.maxSources) || (value.maxSources as number) < 1 || (value.maxSources as number) > 20)) {
    throw new Error("Research maxSources must be an integer between 1 and 20.");
  }
  return {
    query: value.query,
    questions,
    ...(value.geography === undefined ? {} : { geography: value.geography as string }),
    ...(value.targetCustomer === undefined ? {} : { targetCustomer: value.targetCustomer as string }),
    ...(sourceDomains === undefined ? {} : { sourceDomains }),
    maxSources: value.maxSources === undefined ? 10 : value.maxSources as number,
  };
}

function validateProviderResult(
  value: unknown,
  request: ResearchRequest,
): ResearchProviderResult {
  if (!isPlainRecord(value)) throw new Error("Research provider result must be a plain object.");
  canonicalJson(value);
  exactKeys(value, ["summary", "findings", "sources", "unansweredQuestions", "limitations", "completedAt", "usage"], "Research provider result");
  requireText(value.summary, "Research summary", 4000);
  validateTimestamp(value.completedAt, "Research completedAt");
  if (!Array.isArray(value.sources) || value.sources.length > (request.maxSources ?? 10)) {
    throw new Error("Research provider sources exceed the requested source limit.");
  }
  const sourceIds = new Set<string>();
  const sources = value.sources.map((raw, index): ResearchSource => {
    if (!isPlainRecord(raw)) throw new Error(`Research source ${index} must be a plain object.`);
    exactKeys(raw, ["id", "title", "url", "domain", "publishedAt", "retrievedAt", "excerpt"], `Research source ${index}`);
    requireText(raw.id, `Research source ${index}.id`, 128);
    requireText(raw.title, `Research source ${index}.title`, 500);
    requireText(raw.url, `Research source ${index}.url`, 2048, 9);
    requireText(raw.domain, `Research source ${index}.domain`, 253, 3);
    validateTimestamp(raw.retrievedAt, `Research source ${index}.retrievedAt`);
    requireText(raw.excerpt, `Research source ${index}.excerpt`, 5000);
    if (raw.publishedAt !== undefined) validateTimestamp(raw.publishedAt, `Research source ${index}.publishedAt`);
    let url: URL;
    try { url = new URL(raw.url); } catch { throw new Error(`Research source ${index}.url is invalid.`); }
    if (url.protocol !== "https:" || url.username || url.password || url.hostname.toLowerCase() !== (raw.domain as string).toLowerCase()) {
      throw new Error(`Research source ${index} must use an HTTPS URL whose hostname matches its declared domain.`);
    }
    if (request.sourceDomains && !request.sourceDomains.includes(url.hostname.toLowerCase())) {
      throw new Error(`Research source ${index} is outside the requested source-domain allowlist.`);
    }
    if (sourceIds.has(raw.id)) throw new Error("Research source identifiers must be unique.");
    sourceIds.add(raw.id);
    return {
      id: raw.id,
      title: raw.title,
      url: url.toString(),
      domain: url.hostname.toLowerCase(),
      ...(raw.publishedAt === undefined ? {} : { publishedAt: raw.publishedAt as string }),
      retrievedAt: raw.retrievedAt,
      excerpt: raw.excerpt,
    };
  });
  if (!Array.isArray(value.findings) || value.findings.length > 50) {
    throw new Error("Research findings must contain at most 50 items.");
  }
  const answered = new Set<string>();
  const findings = value.findings.map((raw, index): ResearchFinding => {
    if (!isPlainRecord(raw)) throw new Error(`Research finding ${index} must be a plain object.`);
    exactKeys(raw, ["question", "claim", "supportingSourceIds"], `Research finding ${index}`);
    requireText(raw.question, `Research finding ${index}.question`, 500);
    requireText(raw.claim, `Research finding ${index}.claim`, 4000);
    if (!request.questions.includes(raw.question)) throw new Error("Research finding refers to a question that was not requested.");
    if (answered.has(raw.question)) throw new Error("Research provider returned duplicate findings for a question.");
    answered.add(raw.question);
    if (!Array.isArray(raw.supportingSourceIds) || raw.supportingSourceIds.length < 1 || raw.supportingSourceIds.length > 20) {
      throw new Error("Every research finding must cite between 1 and 20 supporting sources.");
    }
    const refs = raw.supportingSourceIds.map((id) => {
      requireText(id, "Research supporting source id", 128);
      if (!sourceIds.has(id)) throw new Error("Research finding references an unknown source.");
      return id;
    });
    if (new Set(refs).size !== refs.length) throw new Error("Research finding contains duplicate source references.");
    return { question: raw.question, claim: raw.claim, supportingSourceIds: refs };
  });
  if (!Array.isArray(value.unansweredQuestions) || value.unansweredQuestions.length > request.questions.length) {
    throw new Error("Research unansweredQuestions must be an array bounded by the requested questions.");
  }
  const unansweredQuestions = value.unansweredQuestions.map((question, index) => {
    requireText(question, `Research unansweredQuestions[${index}]`, 500);
    if (!request.questions.includes(question) || answered.has(question)) {
      throw new Error("Research unanswered questions must be requested and must not also have findings.");
    }
    return question;
  });
  if (new Set(unansweredQuestions).size !== unansweredQuestions.length) {
    throw new Error("Research unanswered questions must be unique.");
  }
  if (answered.size + unansweredQuestions.length !== request.questions.length) {
    throw new Error("Research provider must account for every requested question as answered or unanswered.");
  }
  if (!Array.isArray(value.limitations) || value.limitations.length > 20) {
    throw new Error("Research limitations must contain at most 20 items.");
  }
  const limitations = value.limitations.map((limitation, index) => {
    requireText(limitation, `Research limitation ${index}`, 1000);
    return limitation;
  });
  let usage: CapabilityUsage | undefined;
  if (value.usage !== undefined) {
    if (!isPlainRecord(value.usage)) throw new Error("Research provider usage must be an object.");
    exactKeys(value.usage, ["costMicros", "units"], "Research provider usage");
    if (!Number.isSafeInteger(value.usage.costMicros) || (value.usage.costMicros as number) < 0) {
      throw new Error("Research provider costMicros must be a non-negative safe integer.");
    }
    let units: UsageUnit[] | undefined;
    if (value.usage.units !== undefined) {
      if (!Array.isArray(value.usage.units) || value.usage.units.length > 20) {
        throw new Error("Research provider usage units must contain at most 20 entries.");
      }
      const seenUnits = new Set<string>();
      units = value.usage.units.map((raw, index) => {
        if (!isPlainRecord(raw)) throw new Error(`Research usage unit ${index} must be a plain object.`);
        exactKeys(raw, ["unit", "quantity"], `Research usage unit ${index}`);
        requireText(raw.unit, `Research usage unit ${index}.unit`, 64);
        if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(raw.unit)) {
          throw new Error(`Research usage unit ${index}.unit must be a lowercase identifier.`);
        }
        if (!Number.isSafeInteger(raw.quantity) || (raw.quantity as number) < 0) {
          throw new Error(`Research usage unit ${index}.quantity must be a non-negative safe integer.`);
        }
        if (seenUnits.has(raw.unit)) throw new Error("Research usage unit identifiers must be unique.");
        seenUnits.add(raw.unit);
        return { unit: raw.unit, quantity: raw.quantity as number };
      });
    }
    usage = {
      costMicros: value.usage.costMicros as number,
      ...(units === undefined ? {} : { units }),
    };
  }
  return {
    summary: value.summary,
    findings,
    sources,
    unansweredQuestions,
    limitations,
    completedAt: value.completedAt,
    ...(usage ? { usage } : {}),
  };
}

/**
 * Create a read-only Research Specialist capability for the Core registry.
 *
 * Research output is source-linked provider output, not independent proof that
 * each claim is true. Core evidence capture and evaluator policy remain the
 * authority for run-level completion and verification.
 */
export function createResearchCapability(
  provider: ResearchProvider,
  options: ResearchCapabilityOptions,
): CapabilityRegistration {
  requireText(provider?.providerId, "Research providerId", 128);
  const providerId = provider.providerId;
  if (!Number.isSafeInteger(options?.maxCostMicros) || options.maxCostMicros < 0) {
    throw new Error("Research maxCostMicros must be a non-negative safe integer.");
  }
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 900_000) {
    throw new Error("Research timeoutMs must be between 1 and 900000.");
  }
  const requiredPermissions = options.requiredPermissions ?? ["research.external_sources"];
  if (!Array.isArray(requiredPermissions) || requiredPermissions.length === 0 ||
      requiredPermissions.some((permission) => typeof permission !== "string" || !permission.trim()) ||
      new Set(requiredPermissions).size !== requiredPermissions.length) {
    throw new Error("Research requiredPermissions must contain unique non-empty permission names.");
  }

  return Object.freeze({
    id: RESEARCH_CAPABILITY_ID,
    version: RESEARCH_CAPABILITY_VERSION,
    description: "Researches a bounded market brief and returns source-linked findings with deterministic evidence-coverage diagnostics.",
    inputSchema: requestSchema,
    outputSchema,
    sideEffect: "read_only",
    idempotencySupport: "unsupported",
    maxCostMicros: options.maxCostMicros,
    ...(options.maxUsageUnits ? { maxUsageUnits: options.maxUsageUnits } : {}),
    timeoutMs,
    risk: "low",
    requiredPermissions: [...requiredPermissions],
    async execute(input: Record<string, unknown>, context: ExecutionContext) {
      const request = validateRequest(input);
      const result = validateProviderResult(
        await provider.research(request, {
          idempotencyKey: context.idempotencyKey,
          ...(context.signal ? { signal: context.signal } : {}),
        }),
        request,
      );
      const quality = assessResearchQuality(
        result.findings,
        result.sources,
        result.unansweredQuestions,
      );
      const output = {
        schemaVersion: 2,
        providerId,
        query: request.query,
        summary: result.summary,
        findings: result.findings,
        sources: result.sources,
        unansweredQuestions: result.unansweredQuestions,
        limitations: result.limitations,
        completedAt: result.completedAt,
        quality,
      };
      if (Buffer.byteLength(canonicalJson(output), "utf8") > 128 * 1024) {
        throw new Error("Research output exceeds the 128 KiB result limit.");
      }
      return {
        output,
        summary: `Research completed with ${result.findings.length} findings and ${result.sources.length} source records.`,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    },
  });
}
