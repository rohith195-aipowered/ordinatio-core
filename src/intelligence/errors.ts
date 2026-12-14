export class IntelligenceBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntelligenceBudgetExceededError";
  }
}

export class DuplicateIntelligenceRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuplicateIntelligenceRequestError";
  }
}

export class IntelligenceRequestConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntelligenceRequestConflictError";
  }
}

export class IntelligenceBudgetPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntelligenceBudgetPolicyError";
  }
}

export class IntelligenceProviderCallError extends Error {
  constructor(message = "Intelligence provider request failed.") {
    super(message);
    this.name = "IntelligenceProviderCallError";
  }
}

export class IntelligenceModelTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntelligenceModelTimeoutError";
  }
}

export class IntelligenceAuditPersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntelligenceAuditPersistenceError";
  }
}
