import { MemoryExecutionStore } from "../core/memory-execution-store.js";
import { StaticPolicyEngine } from "../core/policy.js";
import { createReferenceHost } from "./reference-host.js";
import { createResearchCapability } from "../intelligence/research-specialist.js";
import { TavilyResearchProvider } from "../providers/tavily-research-provider.js";

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const apiKey = requiredEnv("TAVILY_API_KEY");
const costPerCreditMicros = Number(requiredEnv("TAVILY_COST_PER_CREDIT_MICROS"));
if (!Number.isSafeInteger(costPerCreditMicros) || costPerCreditMicros < 0) {
  throw new Error("TAVILY_COST_PER_CREDIT_MICROS must be a non-negative safe integer.");
}
if (costPerCreditMicros === 0) {
  console.warn("Cost conversion is zero: this is a connectivity/runtime test only; usage will not be monetized.");
}

const provider = new TavilyResearchProvider({ apiKey, costPerCreditMicros });
const researchCapability = createResearchCapability(provider, {
  maxCostMicros: Number(process.env.TAVILY_MAX_COST_MICROS ?? "0"),
  timeoutMs: 120_000,
});

const store = new MemoryExecutionStore();
const host = createReferenceHost({
  identity: { subject: "local-founder", tenantIds: ["local-tenant"] },
  tenantId: "local-tenant",
  workerId: "local-research-worker",
  createStore: () => store,
  capabilities: [researchCapability],
  planner: {
    async createPlan(objective) {
      return {
        objectiveId: objective.id,
        rationale: "Run the bounded Research Specialist capability for the requested market brief.",
        steps: [{
          id: "research-market",
          description: "Retrieve source-linked market research",
          capability: "research.market_brief",
          capabilityVersion: "1.0.0",
          input: {
            query: "Premium home services market in Hyderabad",
            questions: [
              "What are the current trends in premium home services in Hyderabad?",
              "Which customer needs are emphasized by providers and market sources?"
            ],
            geography: "Hyderabad, India",
            targetCustomer: "Premium apartment households",
            maxSources: 5
          },
          dependsOn: [],
          risk: "low",
          requiresApproval: false
        }]
      };
    }
  },
  evaluator: {
    async evaluate(_objective, _plan, results) {
      const output = results.get("research-market")?.output;
      const passed = !!output && Array.isArray(output.sources) && output.sources.length > 0;
      return {
        passed,
        satisfiedCriteria: passed ? ["A source-linked research brief is returned."] : [],
        unmetCriteria: passed ? [] : ["A source-linked research brief is returned."],
        explanation: passed
          ? "The Research Specialist returned source-linked research records."
          : "The Research Specialist did not return usable source records."
      };
    }
  },
  policyEngine: new StaticPolicyEngine([{
    id: "local-research-allow",
    principal: "local-founder",
    capability: "research.market_brief",
    permissions: ["research.external_sources"],
    maxRisk: "low",
    allowedSideEffects: ["read_only"],
    allowUnsupportedIdempotency: true
  }]),
  approvalGate: {
    async requestApproval() {
      return { approved: true, approverId: "local-development-operator" };
    }
  },
  authorizeOperator: async () => true
});

await host.start();
const run = await host.submit({
  id: `tavily-runtime-${Date.now()}`,
  description: "Produce a source-linked brief on premium home services in Hyderabad.",
  successCriteria: ["A source-linked research brief is returned."]
});

const step = run.steps.find((item) => item.step.id === "research-market");
const output = step?.result?.output;
if (run.status !== "succeeded" || !output) {
  console.error("ORDINATIO RESEARCH RUN FAILED");
  console.error("Run status:", run.status);
  console.error("Step status:", step?.status ?? "missing");
  console.error("Step error:", step?.error ?? "none");
  process.exitCode = 1;
} else {
  const sources = Array.isArray(output.sources) ? output.sources : [];
  const findings = Array.isArray(output.findings) ? output.findings : [];
  console.log("ORDINATIO RESEARCH RUNTIME SUCCESSFUL");
  console.log("Run status:", run.status);
  console.log("Capability:", step.step.capability + "@" + step.step.capabilityVersion);
  console.log("Provider:", output.providerId);
  console.log("Summary:", output.summary);
  console.log("Sources:", sources.length);
  for (const [index, source] of sources.entries()) {
    console.log(`Source ${index + 1}: ${source.title}`);
    console.log("URL:", source.url);
    console.log("Excerpt:", source.excerpt);
  }
  console.log("Findings:", findings.length);
  for (const [index, finding] of findings.entries()) {
    console.log(`Finding ${index + 1} — ${finding.question}`);
    console.log("Claim:", finding.claim);
    console.log("Supporting source IDs:", finding.supportingSourceIds.join(", "));
  }
  const unanswered = Array.isArray(output.unansweredQuestions) ? output.unansweredQuestions : [];
  console.log("Unanswered questions:", unanswered.length);
  for (const question of unanswered) console.log("-", question);
  console.log("Limitations:");
  for (const limitation of Array.isArray(output.limitations) ? output.limitations : []) {
    console.log("-", limitation);
  }
  console.log("Reported usage cost (USD micros):", step.result?.usage?.costMicros ?? "not reported");
}
