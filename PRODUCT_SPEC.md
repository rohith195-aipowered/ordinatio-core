# ORDINATIO — Product & Technical Specification

**Version:** 0.1  
**Status:** Foundational product direction; architecture decisions are marked accepted or proposed.  
**Product category:** Autonomous Business System  
**Core architecture:** Hybrid AI workforce — central governance, specialist execution.

> **Product promise:** Tell ORDINATIO what you want your business to accomplish. It understands the objective and business context, creates an execution plan, delegates work to specialist capabilities, governs actions through a durable runtime, and verifies the outcome.

---

## 1. Product definition

ORDINATIO is an autonomous business system designed to help people create, launch, operate, and grow businesses through coordinated AI capabilities.

It combines:

1. **Central business intelligence** that understands objectives and coordinates work.
2. **Specialist agents and capabilities** that perform domain-specific work.
3. **A durable execution runtime** that governs actions, state, permissions, recovery, and verification.
4. **Persistent structured business context** shared across the system.
5. **External integrations** that connect the business to real applications and services.
6. **A human control plane** for visibility, approvals, policy, and intervention.

The user delegates outcomes rather than manually coordinating tools, employees, agents, and workflows.

### Core principle

- Applications and users describe outcomes.
- Intelligence interprets objectives and proposes plans.
- Specialists perform bounded work.
- The runtime authorizes and governs execution.
- Evidence establishes whether outcomes actually occurred.
- The business owner retains authority.

ORDINATIO must not be reduced to a chatbot, an agent marketplace, a generic no-code automation builder, or a collection of disconnected AI employees.

## 2. Customers and jobs to be done

### Aspiring founders

Help a person turn an idea into a functioning business:
- Research and validate opportunities.
- Develop a business model, positioning, and pricing.
- Create brand identity and business assets.
- Build websites, storefronts, and basic digital infrastructure.
- Prepare marketing and customer acquisition.
- Coordinate launch activities and measure progress.

### Existing small and growing businesses

Help an operating business coordinate work:
- Marketing and sales operations.
- Customer communication and support.
- Scheduling and workforce coordination.
- Order, booking, and service workflows.
- Administrative and finance workflows.
- Monitoring, exception handling, and operational reporting.

These audiences share the same underlying platform. Their onboarding, default workflows, and product experiences may differ.

## 3. Product capability domains

The long-term product has six domains. These are capability families, not six separate applications.

### 3.1 Business creation
- Market, customer, and competitor research.
- Business model and offer design.
- Positioning, naming, and brand strategy.
- Pricing and launch planning.
- Business plans and execution roadmaps.

### 3.2 Digital infrastructure
- Website and landing-page creation.
- E-commerce storefronts.
- Basic internal applications and forms.
- Booking and lead-capture systems.
- Business email and approved integrations.
- Testing and deployment workflows.

### 3.3 Marketing and growth
- Marketing strategy and campaign planning.
- Content calendars, copy, and creative assets.
- SEO research and optimization.
- Social publishing preparation and execution.
- Advertising campaign setup within authorized budgets.
- Performance analysis.

### 3.4 Sales and customer acquisition
- Prospect research and qualification.
- Lead enrichment using permitted sources.
- Personalized outreach preparation.
- Approved email and messaging workflows.
- Follow-up scheduling and pipeline updates.
- Conversion analysis.

### 3.5 Customer experience
- Inquiry and support handling.
- Booking and order assistance.
- Customer onboarding and updates.
- Email and voice interactions.
- Feedback collection and complaint escalation.

### 3.6 Business operations
- Employee and contractor coordination.
- Scheduling and task allocation.
- Order, booking, and service execution.
- Invoice preparation and payment-status monitoring.
- Expense categorization and financial summaries.
- Operational monitoring and reconciliation.

Regulated, legal, tax, accounting, and other professional services must be appropriately bounded. ORDINATIO may organize information and prepare work, but must not falsely represent itself as a licensed professional or guarantee compliance.

## 4. Architecture overview

The system has six logical layers.

### Layer 1 — Business Context
Maintains the authoritative structured representation of a business:
- Identity, industry, location, and business model.
- Products, services, prices, and terms.
- Customers and interaction records.
- Employees, contractors, and agent assignments.
- Goals, constraints, and policies.
- Brand guidelines and operational procedures.
- Commitments, active work, and execution history.

Business facts must carry provenance and status. Distinguish verified facts, user-provided facts, external observations, agent assumptions, proposed changes, approved changes, and historical records. Agents must not silently promote assumptions into authoritative facts.

### Layer 2 — Central Intelligence
Coordinates business-level work. It is a set of logical components, not one unrestricted agent or one enormous prompt.

- **Intent Interpreter:** Converts requests into structured objectives; detects ambiguity and missing information.
- **Context Resolver:** Retrieves relevant, permission-scoped business context and history.
- **Planning Engine:** Decomposes objectives into tasks, dependencies, constraints, and success criteria.
- **Workforce Coordinator:** Selects specialists/capabilities and assigns bounded tasks.
- **Execution Monitor:** Consumes runtime events, detects blocked work, and proposes replanning.
- **Outcome Reporter:** Summarizes verified results, incomplete objectives, and unresolved issues.

The central intelligence proposes plans and decisions. It does not own durable execution state and cannot bypass the runtime to perform privileged actions.

### Layer 3 — Specialist Workforce
Specialist agents and deterministic capabilities execute bounded work. An agent is not an unrestricted autonomous employee; it is a capability-bearing actor with declared inputs, outputs, permissions, tools, and failure semantics.

### Layer 4 — ORDINATIO Execution Runtime
The authoritative execution mechanism:
- Durable workflow and run state.
- Task transitions and dependency management.
- Policy checks and approvals.
- Idempotency and execution receipts.
- Concurrency control, leases, and fencing.
- Retry classification and timeouts.
- Saga orchestration and compensation.
- Crash recovery and reconciliation.
- Event journal, audit context, and verification state.

The runtime must not depend on an LLM to decide whether a real-world operation succeeded.

### Layer 5 — Integration Layer
Controlled adapters for email, calendars, websites, hosting, databases, payments, communication, social and advertising platforms, CRM, storage, and other business applications.

### Layer 6 — User Experience
A business workspace containing:
- Overview and goals.
- ORDINATIO conversational interface.
- Execution centre.
- Workforce and capability catalogue.
- Approval and governance centre.
- Business context manager.
- Integrations and audit history.

## 5. Accepted workforce architecture decision: Hybrid

**AD-001 — Accepted:** Central governance with specialist execution.

The central intelligence understands the business and coordinates objectives. Specialists have domain responsibility and execute bounded work. The runtime enforces policy and owns execution state.

This is not a swarm of agents negotiating without control, nor one monolithic agent doing everything.

### Central intelligence responsibilities
1. Interpret intent.
2. Resolve business context.
3. Identify desired outcomes and success criteria.
4. Decompose work and dependencies.
5. Select specialist capabilities.
6. Submit a structured plan.
7. Observe runtime events.
8. Replan when justified.
9. Report verified outcomes.

### Specialist domains
Initial domains:
1. Research and Strategy.
2. Brand and Creative.
3. Website and Development.
4. Marketing and Content.
5. Sales and Customer Acquisition.
6. Customer Experience.
7. Business Operations.
8. Finance and Administration.

The first MVP should not implement all eight. Start with a small vertical slice and add specialists only when their contracts and coordination value are proven.

### Agent contract

Every specialist must declare:
- Stable identity and version.
- Domain and capabilities.
- Input and output schemas.
- Required permissions.
- Risk and side-effect classification.
- Execution mode and timeout expectations.
- Verification requirements.
- Retry/idempotency behaviour.
- Failure and escalation states.

Conceptual TypeScript contract:

```ts
interface SpecialistAgent {
  id: string;
  version: string;
  domain: string;
  capabilities: CapabilityDefinition[];

  execute(
    input: AgentExecutionInput,
    context: AgentContext
  ): Promise<AgentExecutionResult>;
}
```

Execution results must distinguish completed, needs approval, needs clarification, blocked, failed, and partially completed. A generated response is not proof of completion.

Agent context should include organization, objective, run, task, principal, scoped permissions, correlation ID, and cancellation signal. Secrets must not be placed in model prompts or ordinary logs.

Agents must not expand permissions, alter policy, bypass approval, access unrelated tenant data, or falsify evidence.

## 6. Capability registry

The registry makes the system extensible. A capability may be implemented by an AI agent, deterministic service, external API, human operator, or composite workflow.

Conceptual contract:

```ts
interface CapabilityDefinition {
  id: string;
  version: string;
  description: string;
  inputSchema: unknown;
  outputSchema: unknown;
  requiredPermissions: string[];
  riskLevel: "low" | "medium" | "high" | "critical";
  executionMode: "sync" | "async" | "human";
  verificationRequirements: string[];
}
```

The registry must support immutable/versioned contracts, compatibility, availability, permission metadata, timeout budgets, rate limits, idempotency declarations, and error classification. Availability and rate-limit policy are trusted host configuration, never planner-provided input. Shared limits must be enforced atomically across workers and isolated by tenant and capability version. Planner output is untrusted; trusted metadata comes from registered capability definitions. The same availability and admission policy must guard forward invocations and compensating invocations, including automatic saga execution, process recovery, and operator-authorized resumption. An admission denial must occur before a compensation receipt is started, must durably record that no provider invocation occurred, and must support safe resumption without fabricating an operator reconciliation. Completed compensation receipts must be reused without consuming a new admission.

An optional trusted `concurrencyLimit` is scoped to `(tenant, capability, immutable version)` and is independent of rate admission. It must be enforced by a durable slot ledger shared across workers. The slot state machine is `reserved`, `active`, `quarantined`, `released`; reserved, active, and quarantined slots consume capacity. Slot activation and started-receipt creation, terminal receipt completion and slot release, and uncertain-receipt transition and quarantine must each be atomic. Acquisition and policy updates serialize on the policy row. Expired reservations may be released only when the exact receipt is absent; expired active work is quarantined, never assumed terminated. Provider cancellation, timeout, local abort, and grace expiry alone are not proof of termination. Forward execution, automatic compensation, startup saga recovery, and operator resumption use the same concurrency governance path. Tenant-scoped limits do not imply provider-global quotas.

## 7. Objective-to-outcome lifecycle

A significant business objective follows this lifecycle:

1. **Intent:** User states a desired outcome.
2. **Context resolution:** Retrieve relevant business facts, policies, and prior work.
3. **Planning:** Produce a structured, dependency-aware plan with success criteria.
4. **Validation:** Validate plan shape, capabilities, inputs, limits, and dependencies.
5. **Governance:** Evaluate permissions, risk, budgets, and approval requirements.
6. **Assignment:** Coordinator assigns tasks to registered capabilities.
7. **Execution:** Runtime persists and governs work; specialists invoke authorized integrations.
8. **Evidence:** Capabilities return provider receipts or other verification artifacts.
9. **Evaluation:** Check evidence against success criteria.
10. **Completion or recovery:** Persist terminal state, or recover/reconcile/escalate unresolved work.
11. **Reporting:** Tell the user what happened, with evidence and remaining work.

An LLM response saying “done” is never sufficient evidence for an external action.

## 8. Runtime boundary and integration

The existing `ordinatio-core` repository is the foundation for the execution runtime. The business-facing platform is a separate application layer that must integrate with it; it must not create a competing orchestration engine or duplicate authoritative run state.

### Ownership boundary

**Application layer owns:**
- Business identity and context.
- Intent interpretation and planning.
- Agent definitions and workforce coordination.
- Capability discovery and selection.
- User experience and business workflows.

**Runtime owns:**
- Authoritative durable run state.
- Task transitions and event journal.
- Leases and concurrency fencing.
- Policy decisions and approval binding.
- Receipts and idempotency records.
- Saga lifecycle, compensation, recovery, and reconciliation.
- Runtime execution outcomes.

Agent conversation state is not authoritative workflow state. If an agent or process crashes, execution resumes from durable state, not from an assumed conversational memory.

### Failure safety
External systems can accept an action while the response is lost. The runtime must not blindly repeat uncertain operations. Use provider idempotency where available, durable receipts, reconciliation, and explicit operator authorization when the outcome cannot be established.

Compensation is an explicit inverse operation, not a database rollback. It can itself fail or become uncertain and must have durable receipts and recovery rules.

The runtime can guarantee its own state transitions and controls, but cannot promise exactly-once external side effects where providers do not support the necessary semantics.

### Existing core boundary
The core is a library, not a deployed business application or worker service. Host applications must invoke documented worker lifecycle hooks, including startup saga recovery, before normal claim loops. Do not describe a host worker as deployed unless it has actually been deployed and verified.

## 9. Business context and memory

Business context is structured organizational state, not merely conversation history.

Initial categories:
- Identity and organization profile.
- Products, services, offers, and pricing.
- Customers, relationships, and consent.
- Employees, contractors, and workforce.
- Policies, limits, and approvals.
- Goals and objectives.
- Brand and operating procedures.
- Integrations and access scopes.
- Execution history, evidence, and commitments.

Each fact should record source, timestamp, verification status, owner, version, and access scope. Updates to authoritative facts must be auditable. Specialists should retrieve only the context needed for their task and permitted by tenant and role.

## 10. Governance and autonomy

Support four configurable levels:

1. **Assist:** Suggest actions; user executes.
2. **Approve:** Prepare actions; wait for authorization.
3. **Supervised autonomy:** Execute allowed action classes within defined limits; escalate exceptions.
4. **Delegated autonomy:** Execute authorized workflows independently and report outcomes.

Autonomy is configured by organization, agent, capability, action type, spending limit, data scope, and integration—not by one blanket switch.

### Approval lifecycle
1. Specialist proposes an action.
2. Runtime evaluates trusted capability metadata and policy.
3. If approval is required, execution pauses durably.
4. Authorized user reviews exact action, scope, and consequences.
5. User approves, rejects, or revises.
6. Runtime revalidates policy and approval binding.
7. Execution proceeds or terminates.

Approvals must be attributable, durable, scoped to the exact action/plan/policy revision, and auditable. An approval must not silently authorize future unrelated actions.

High-impact actions such as external publication, outbound messaging, spending, refunds, destructive data changes, and legal/financial commitments need explicit policy boundaries.

## 11. Data and integration architecture

Initial technology direction:
- TypeScript for application and runtime integration.
- PostgreSQL for authoritative structured business/application metadata.
- Object storage for documents and generated assets.
- Queue/event delivery for asynchronous work.
- Model-provider abstraction for reasoning and generation.
- Adapter-based external integrations.
- Web application for the business workspace.

The runtime persistence model remains authoritative for execution. Do not create a second source of truth for run state.

Logical entities (not a requirement to create every table immediately):
- Organization, User, Membership.
- BusinessProfile, BusinessFact, BusinessGoal, BusinessPolicy.
- Customer, Product, Service, Employee, Contractor.
- AgentDefinition, Capability, AgentAssignment.
- Objective, Plan, Workflow, Task.
- Approval, Integration, CredentialReference.
- Evidence, AuditEvent.

Every organization-owned record must be tenant-scoped. Enforce tenant isolation, role-based access, resource ownership, integration credential isolation, and auditability. Credentials remain in a secure secret store; agents receive scoped operations or references, never raw secrets.

Integration adapters must declare supported operations, schemas, scopes, authentication, idempotency, rate limits, timeouts, error classification, and reconciliation strategy.

## 12. User experience

Initial workspace areas:

### Overview
Business goals, active objectives, running workflows, pending approvals, completed work, and exceptions.

### ORDINATIO
Natural-language delegation, questions, status requests, plan revisions, and approvals.

### Execution Centre
Objectives, plans, task dependencies, agent assignments, state, errors, recovery, and verification evidence.

### Workforce
Specialists, capabilities, responsibilities, permissions, assignments, and reliability.

### Governance
Approvals, policies, autonomy levels, spending limits, integration permissions, and audit history.

### Business Context
Business identity, offers, pricing, brand, goals, customers, policies, and operating information.

The most important UX is the relationship between founder, business context, and execution—not a dashboard full of decorative metrics.

## 13. First MVP: Business Launch System

**Target:** An individual founder or small business owner.  
**Outcome:** Turn a defined business idea into a functioning digital business presence and prepare its first customer-acquisition workflow.

Initial vertical slice:
1. Create a business workspace and structured profile.
2. Research a market and competitors with source evidence.
3. Prepare positioning and brand messaging.
4. Generate a website plan and content.
5. Build and test a website through a development capability.
6. Prepare deployment and require approval where configured.
7. Deploy through an authorized integration.
8. Verify the live URL independently.
9. Research a prospect list using permitted sources.
10. Prepare personalized outreach and require approval before sending.
11. Record provider outcomes and update business context.

The first technical proof should be smaller: one user objective → context resolution → central plan → one Research specialist → registered capability → runtime-governed execution → evidence-backed result → central coordinator receives and interprets the result. Then add a second specialist to prove cross-agent coordination.

## 14. Roadmap

### Milestone 1 — Runtime foundation
Continue hardening durable execution, recovery, saga behaviour, leases, fencing, reconciliation, and verification. Exit: a real workflow survives controlled process interruption without unsafe duplicate external actions.

### Milestone 2 — Business context and capability contracts
Organization model, business profile, goals, policies, structured facts, context retrieval, agent and capability contracts. Exit: a specialist can retrieve accurate, permission-scoped business context and invoke a registered capability through a stable contract.

### Milestone 3 — Capability framework
Registry, versioning, adapters, permissions, execution modes, evidence, and error semantics. Exit: capabilities can be discovered, authorized, executed, and verified.

### Milestone 4 — Central intelligence
Intent interpretation, planning, dependency decomposition, workforce coordination, monitoring, and replanning. Exit: a business objective becomes a valid, governed execution plan.

### Milestone 5 — Initial specialists
Research, Brand, and Development first; add Marketing and Sales after the vertical slice is proven. Exit: multiple specialists coordinate through one durable workflow.

### Milestone 6 — Business workspace
Authentication, onboarding, conversational interface, execution centre, workforce, approvals, and business context. Exit: a founder can use the platform without knowing internal orchestration details.

### Milestone 7 — End-to-end MVP
Business onboarding → research → brand → website → deployment verification → prospect research → approved outreach. Exit: a real founder delegates work and receives verifiable deliverables.

### Milestone 8 — Ongoing operations
Customer support, voice/email, finance workflows, employee coordination, and industry-specific capabilities.

## 15. Acceptance criteria

The MVP is not complete because agents produce convincing text.

### Context
- Business facts persist across sessions.
- Facts have provenance and verification status.
- Specialists receive relevant, tenant-scoped context.
- Changes are versioned and auditable.

### Planning and workforce
- Objectives have explicit success criteria.
- Plans have validated dependencies and bounded tasks.
- Specialists are selected from registered capabilities.
- Inputs/outputs are schema-validated.
- Agent permission boundaries are enforced.
- Failures and partial results are visible.

### Runtime
- Workflow state survives process restarts.
- Duplicate execution is controlled.
- Uncertain external operations are reconciled before retry.
- Leases and concurrency are fenced.
- Compensation is durable and auditable.
- Terminal states have supporting evidence.

### Governance
- Approval requirements are enforced by runtime policy.
- Rejected or unauthorized actions cannot execute.
- Permissions are checked at execution time.
- Financial and external-action limits are enforceable.

### Verification and UX
- Website publication is verified externally.
- Research retains source evidence.
- Outreach records reflect provider outcomes.
- Completion claims are evidence-backed.
- Users can inspect plans, progress, failures, approvals, and results.

## 16. Non-functional requirements

- **Reliability:** durable state, controlled concurrency, idempotency, explicit uncertain outcomes, safe recovery.
- **Security:** tenant isolation, least privilege, secure credentials, auditability, prompt-injection resistance, untrusted-content boundaries.
- **Observability:** correlation IDs, traces, structured logs, agent records, provider receipts, failure classifications, recovery records.
- **Performance:** asynchronous long-running work, progress streaming, bounded context, configurable model selection.
- **Cost control:** per-organization and per-workflow budgets, model policies, execution limits, approvals at configured thresholds.
- **Extensibility:** versioned capability contracts and adapters without replacing the execution architecture.

## 17. Evaluation strategy

Test at five levels:
1. Unit tests for contracts, validation, policies, and state transitions.
2. Runtime integration tests for persistence, leases, concurrency, recovery, and compensation.
3. Agent evaluations for quality, context fidelity, tool selection, policy compliance, and escalation.
4. End-to-end tests with process termination, duplicate events, external failures, approval pauses, and recovery.
5. Real-world validation measuring verified outcomes, user time saved, cost, failure rate, and adoption.

## 18. Explicit non-goals for the initial release

- Replacing every business application.
- Building a proprietary foundation model.
- Creating an unrestricted agent swarm.
- Supporting every integration on day one.
- Unlimited autonomous financial decisions.
- Replacing regulated professional services.
- Guaranteeing revenue or business success.
- Becoming a generic no-code automation builder.
- Supporting every industry-specific workflow immediately.

## 19. Architectural decision register

| ID | Decision | Status |
|---|---|---|
| AD-001 | Hybrid central governance and specialist execution | **Accepted** |
| AD-002 | Runtime owns authoritative execution state | Proposed |
| AD-003 | Shared structured business context | Proposed |
| AD-004 | Capabilities use explicit versioned contracts | Proposed |
| AD-005 | Consequential actions pass runtime policy checks | Proposed |
| AD-006 | Progressive, configurable autonomy | Proposed |
| AD-007 | Evidence-based outcome verification | Proposed |
| AD-008 | Business Launch System as first end-to-end MVP | Proposed |
| AD-009 | Industry-agnostic long-term architecture | Proposed |

Proposed decisions require technical validation before being treated as implementation contracts. Accepted decisions should not be casually reversed.

---

## Final definition

**ORDINATIO is an autonomous business system that combines centralized business intelligence, specialist AI capabilities, shared business context, and a governed execution runtime to help people create, launch, operate, and grow businesses.**

The central intelligence understands the business and coordinates work. Specialists execute domain-specific responsibilities. The runtime governs execution, state, permissions, recovery, and verification. The business owner delegates outcomes while retaining control.

**ORDINATIO should not simply tell people what to do. It should help them get it done.**
