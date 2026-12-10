export class PlanValidationError extends Error {
  constructor(message: string) { super(message); this.name = "PlanValidationError"; }
}
export class MissingCapabilityError extends Error {
  constructor(capabilityId: string) {
    super(`No capability registered with id: ${capabilityId}`);
    this.name = "MissingCapabilityError";
  }
}
