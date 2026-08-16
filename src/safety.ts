import type { PlannedAction, ScreenState } from "./types.js";

export interface SafetyPolicy {
  readonly minObjectConfidence: number;
  readonly maxUncertainty: number;
  readonly allowedActions: readonly PlannedAction["kind"][];
  readonly maxRepeatedActions: number;
  readonly requireConfirmationFor: readonly PlannedAction["risk"][];
}

export const conservativeSafetyPolicy: SafetyPolicy = {
  minObjectConfidence: 0.9,
  maxUncertainty: 0.2,
  allowedActions: ["click", "move", "key", "wait", "stop"],
  maxRepeatedActions: 2,
  requireConfirmationFor: ["high"],
};

export interface GateDecision {
  readonly allow: boolean;
  readonly reason: string;
  readonly requiresConfirmation: boolean;
}

export class ActionGate {
  private readonly seen = new Map<string, number>();

  public constructor(private readonly policy: SafetyPolicy = conservativeSafetyPolicy) {}

  public evaluate(action: PlannedAction, state: ScreenState): GateDecision {
    if (!this.policy.allowedActions.includes(action.kind)) {
      return { allow: false, requiresConfirmation: false, reason: `Action kind '${action.kind}' is disabled.` };
    }

    if (action.risk === "high") {
      return { allow: false, requiresConfirmation: true, reason: "High-risk action requires explicit confirmation." };
    }

    if (state.uncertainty > this.policy.maxUncertainty) {
      return { allow: false, requiresConfirmation: false, reason: "Screen state is too uncertain for input." };
    }

    if (action.targetObjectId !== undefined) {
      const target = state.objects.find((object) => object.id === action.targetObjectId);
      if (target === undefined) {
        return { allow: false, requiresConfirmation: false, reason: "Target object is no longer visible." };
      }
      if (target.confidence < this.policy.minObjectConfidence) {
        return { allow: false, requiresConfirmation: false, reason: "Target object confidence is below policy." };
      }
    }

    const repeats = this.seen.get(action.id) ?? 0;
    if (repeats >= this.policy.maxRepeatedActions) {
      return { allow: false, requiresConfirmation: false, reason: "Repeated-action limit reached." };
    }

    if (this.policy.requireConfirmationFor.includes(action.risk)) {
      return { allow: false, requiresConfirmation: true, reason: "Action risk level requires confirmation." };
    }

    return { allow: true, requiresConfirmation: false, reason: "Action meets the safety policy." };
  }

  public record(action: PlannedAction): void {
    this.seen.set(action.id, (this.seen.get(action.id) ?? 0) + 1);
  }
}
