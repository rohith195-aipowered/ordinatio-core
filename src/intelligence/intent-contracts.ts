/**
 * Application-layer contracts for governed founder-intent intake.
 *
 * These types intentionally contain no tenant, principal, permission, approval,
 * trusted-context, or execution authority. A verified host supplies identity
 * separately in later GAP-012 slices.
 */

export type IntentJsonValue =
  | null
  | boolean
  | number
  | string
  | IntentJsonValue[]
  | { [key: string]: IntentJsonValue };

export type IntentFactOrigin = "user_stated" | "inferred";
export type ClarificationAnswerType = "text" | "single_choice" | "number" | "location";

export interface FounderIntentRequest {
  /** User-authored content for this turn; never a model-generated objective. */
  message: string;
  /** Application conversation correlation key, not an authorization identity. */
  conversationId: string;
  /** Optional BCP-47 language tag used only for response localization. */
  locale?: string;
}

export interface ExtractedIntentFact {
  id: string;
  key: string;
  value: IntentJsonValue;
  origin: IntentFactOrigin;
  /** Short supporting excerpt when the fact was explicitly stated or inferred. */
  supportingText?: string;
}

export interface IntentConflict {
  id: string;
  description: string;
  /** At least two known fact IDs whose values cannot safely be reconciled. */
  factIds: string[];
}

export interface ClarificationQuestion {
  id: string;
  question: string;
  reason: string;
  required: boolean;
  answerType: ClarificationAnswerType;
  /** Required for single_choice; forbidden for other answer types. */
  choices?: string[];
}

export interface ExplicitAssumption {
  id: string;
  statement: string;
  rationale: string;
  /** If true, a materially relevant confirmation is required before readiness. */
  requiresConfirmation: boolean;
}

export interface NeedsClarificationInterpretation {
  schemaVersion: 1;
  status: "needs_clarification";
  understoodGoal: string;
  questions: ClarificationQuestion[];
  knownFacts: ExtractedIntentFact[];
  missingInformation: string[];
  conflicts: IntentConflict[];
}

export interface ReadyForObjectiveInterpretation {
  schemaVersion: 1;
  status: "ready_for_objective";
  goal: string;
  desiredOutcomes: string[];
  extractedFacts: ExtractedIntentFact[];
  assumptions: ExplicitAssumption[];
  unresolvedRisks: string[];
}

export type IntentInterpretation =
  | NeedsClarificationInterpretation
  | ReadyForObjectiveInterpretation;
