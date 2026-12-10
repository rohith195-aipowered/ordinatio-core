import { Orchestrator } from "../core/orchestrator.js";
import type { Capability, Evaluator, Planner } from "../core/types.js";

const objective = {
  id: "demo-001",
  description: "Prepare a concise operational status report.",
  successCriteria: ["A report is produced with the requested title."],
  tenantId: "demo-tenant",
  requestedBy: "local-demo",
};

const planner: Planner = {
  async createPlan(input) {
    return {
      objectiveId: input.id,
      rationale: "A deterministic report capability can satisfy this objective.",
      steps: [{
        id: "produce-report",
        description: "Produce the operational report",
        capability: "report.create",
        input: { title: "Operational status", sections: ["Current state", "Open decisions", "Next actions"] },
        dependsOn: [],
        risk: "low",
        requiresApproval: false,
      }],
    };
  },
};

const reportCapability: Capability = {
  id: "report.create",
  description: "Creates a structured report from supplied sections.",
  async execute(input) {
    return {
      summary: "Report created.",
      output: { title: input.title, sections: input.sections, created: true },
    };
  },
};

const evaluator: Evaluator = {
  async evaluate(_objective, _plan, results) {
    const report = results.get("produce-report")?.output;
    const passed = report?.created === true && report?.title === "Operational status";
    return {
      passed,
      satisfiedCriteria: passed ? ["A report is produced with the requested title."] : [],
      unmetCriteria: passed ? [] : ["A report is produced with the requested title."],
      explanation: passed ? "The required report was produced." : "The required report was not produced.",
    };
  },
};

const runtime = new Orchestrator({
  planner,
  evaluator,
  capabilities: [reportCapability],
  approvalGate: { async requestApproval() { return false; } },
});

const result = await runtime.run(objective);
console.log(JSON.stringify(result, null, 2));
