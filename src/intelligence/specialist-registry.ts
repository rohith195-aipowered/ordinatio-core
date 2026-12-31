import { CapabilityRegistry } from "../core/capability-registry.js";
import { cloneAndFreezeJson } from "../core/plan-validator.js";
import type { SpecialistDefinition, SpecialistIdentity, SpecialistCatalogue } from "./specialist-catalogue.js";
import { validateSpecialistEnablement } from "./specialist-catalogue.js";
import { validateSpecialistContract, type SpecialistContract } from "./specialist-contract.js";

export interface RegisteredSpecialist {
  definition: SpecialistDefinition;
  contract: SpecialistContract;
  capabilities: ReadonlyArray<{
    id: string;
    version: string;
    description: string;
    requiredPermissions: string[];
    timeoutMs: number;
  }>;
}

function identityKey(id: string, version: string): string {
  return `${id}@${version}`;
}

/**
 * Trusted composition boundary for specialist definitions, contracts and exact
 * Core capability versions. It is a read-only registry, not an execution engine.
 */
export class SpecialistRegistry {
  readonly #specialists = new Map<string, RegisteredSpecialist>();
  readonly #enabled: ReadonlySet<string>;

  constructor(input: {
    catalogue: SpecialistCatalogue;
    capabilityRegistry: CapabilityRegistry;
    contracts: readonly SpecialistContract[];
    enabledSpecialists: readonly SpecialistIdentity[];
  }) {
    if (!Array.isArray(input.contracts) || input.contracts.length === 0 || input.contracts.length > 100) {
      throw new Error("Specialist registry requires between 1 and 100 contracts.");
    }
    const enabled = validateSpecialistEnablement(input.catalogue, input.enabledSpecialists);
    this.#enabled = new Set(enabled);
    const contracts = new Map<string, SpecialistContract>();

    for (const candidate of input.contracts) {
      const contract = validateSpecialistContract(candidate);
      const key = identityKey(contract.specialistId, contract.specialistVersion);
      if (contracts.has(key)) throw new Error(`Duplicate specialist contract ${key}.`);
      contracts.set(key, contract);
    }

    for (const definition of input.catalogue.list()) {
      const key = identityKey(definition.id, definition.version);
      const contract = contracts.get(key);
      if (!contract) throw new Error(`Specialist ${key} has no matching contract.`);
      const capabilities = definition.capabilityBindings.map((binding) => {
        const capability = input.capabilityRegistry.resolve(binding.capabilityId, binding.capabilityVersion);
        const requiredPermissions = [...(capability.requiredPermissions ?? [])];
        const outsideCeiling = requiredPermissions.filter((permission) => !contract.permissionCeiling.includes(permission));
        if (outsideCeiling.length) {
          throw new Error(`Specialist ${key} contract does not permit capability permissions: ${outsideCeiling.join(", ")}.`);
        }
        if (capability.timeoutMs > contract.execution.maxTaskDurationMs) {
          throw new Error(`Capability ${capability.id}@${capability.version} exceeds specialist ${key} task duration ceiling.`);
        }
        return {
          id: capability.id,
          version: capability.version,
          description: capability.description,
          requiredPermissions,
          timeoutMs: capability.timeoutMs,
        };
      });
      this.#specialists.set(key, Object.freeze({
        definition,
        contract,
        capabilities: Object.freeze(capabilities),
      }));
    }

    for (const key of contracts.keys()) {
      if (!this.#specialists.has(key)) throw new Error(`Specialist contract ${key} has no catalogue definition.`);
    }
    Object.freeze(this);
  }

  resolve(identity: SpecialistIdentity): RegisteredSpecialist {
    const key = identityKey(identity.specialistId, identity.specialistVersion);
    if (!this.#enabled.has(key)) throw new Error(`Specialist ${key} is not enabled for this tenant.`);
    const specialist = this.#specialists.get(key);
    if (!specialist) throw new Error(`Specialist ${key} is not registered.`);
    return cloneAndFreezeJson(specialist);
  }

  resolveCapability(identity: SpecialistIdentity, capabilityId: string, capabilityVersion: string): {
    specialist: RegisteredSpecialist;
    capability: RegisteredSpecialist["capabilities"][number];
  } {
    const specialist = this.resolve(identity);
    const capability = specialist.capabilities.find((item) =>
      item.id === capabilityId && item.version === capabilityVersion);
    if (!capability) {
      throw new Error(`Specialist ${identity.specialistId}@${identity.specialistVersion} is not bound to capability ${capabilityId}@${capabilityVersion}.`);
    }
    return { specialist, capability };
  }

  listEnabled(): RegisteredSpecialist[] {
    return [...this.#enabled].map((key) => this.#specialists.get(key)!)
      .map((item) => structuredClone(item));
  }
}
