import type { ExecutionEvent, ExecutionEventActor, ExecutionEventSubject, ExecutionEventFencingContext } from "./types.js";

type EventInput = Omit<ExecutionEvent, "sequence">;

const actorTypes = new Set(["runtime", "worker", "provider_adapter", "operator", "application"]);
const subjectTypes = new Set(["run", "step", "receipt", "slot", "saga"]);

function nonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Execution event ${field} must be a non-empty string.`);
}

function validateFencingContext(value: ExecutionEventFencingContext | undefined): void {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Execution event fencingContext must be an object.");
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) nonEmpty(item, `fencingContext.${key}`);
  }
}

export function normalizeExecutionEvent(event: EventInput): Omit<ExecutionEvent, "sequence"> {
  nonEmpty(event.id, "id");
  nonEmpty(event.runId, "runId");
  nonEmpty(event.type, "type");
  if (!Number.isFinite(Date.parse(event.occurredAt))) throw new Error("Execution event occurredAt must be a valid timestamp.");
  const actor: ExecutionEventActor = event.actor ?? { type: "runtime" };
  if (!actorTypes.has(actor.type)) throw new Error("Execution event actor type is invalid.");
  if (actor.id !== undefined) nonEmpty(actor.id, "actor.id");
  const subject: ExecutionEventSubject = event.subject ?? {
    type: event.stepId ? "step" : "run",
    id: event.stepId ?? event.runId,
  };
  if (!subjectTypes.has(subject.type)) throw new Error("Execution event subject type is invalid.");
  nonEmpty(subject.id, "subject.id");
  if (event.correlationId !== undefined) nonEmpty(event.correlationId, "correlationId");
  if (event.causationId !== undefined) nonEmpty(event.causationId, "causationId");
  validateFencingContext(event.fencingContext);
  return {
    ...structuredClone(event),
    schemaVersion: 1,
    actor,
    subject,
    recordedAt: event.recordedAt ?? new Date().toISOString(),
  };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stable(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** Compare caller-supplied content without generated sequence/recording time. */
export function sameExecutionEvent(existing: ExecutionEvent, candidate: EventInput): boolean {
  const left = { ...existing } as Record<string, unknown>;
  delete left.sequence;
  delete left.recordedAt;
  const normalized = normalizeExecutionEvent(candidate) as Record<string, unknown>;
  delete normalized.recordedAt;
  return stable(left) === stable(normalized);
}
