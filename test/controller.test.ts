import { describe, expect, it } from "vitest";
import { ReflexController, type Frame, type HighLevelReasoner, type PlannedAction, type ReflexVision } from "../src/index.js";

const action: PlannedAction = {
  id: "click-blue-circle",
  kind: "click",
  targetObjectId: "blue-circle",
  risk: "low",
  reason: "Target object is stable and safe.",
};

describe("ReflexController", () => {
  it("uses the reflex policy without calling a high-level reasoner", async () => {
    const executed: PlannedAction[] = [];
    const controller = new ReflexController({
      goal: "Click the blue circle.",
      frameSource: { nextFrame: async (): Promise<Frame> => ({ id: 1, timestampMs: 1, width: 100, height: 100, payload: null }) },
      reflexVision: {
        observe: async () => ({
          frameId: 1,
          rois: [],
          objects: [{ id: "blue-circle", label: "blue_circle", bounds: { x: 10, y: 20, width: 30, height: 30 }, confidence: 0.98 }],
          uncertainty: 0.02,
          changed: true,
          events: ["target_stable"],
        }),
      },
      reflexPolicy: { propose: () => action },
      input: { execute: async (nextAction) => void executed.push(nextAction) },
      clock: { now: () => 10 },
    });

    const result = await controller.tick();

    expect(result).toMatchObject({ accepted: true, executed: true });
    expect(executed).toEqual([action]);
  });

  it("executes a high-confidence action proposed by the reasoner", async () => {
    const executed: PlannedAction[] = [];
    const vision: ReflexVision = {
      observe: async () => ({
        frameId: 1,
        rois: [],
        objects: [{ id: "blue-circle", label: "blue_circle", bounds: { x: 10, y: 20, width: 30, height: 30 }, confidence: 0.98 }],
        uncertainty: 0.02,
        changed: true,
        events: ["unknown_scene"],
      }),
    };
    const reasoner: HighLevelReasoner = {
      reason: async () => ({
        sceneLabel: "canvas_ready",
        proposedRois: [],
        action,
        confidence: 0.99,
        needUserConfirmation: false,
        explanation: "The target is visible.",
      }),
    };
    const controller = new ReflexController({
      goal: "Click the blue circle.",
      frameSource: { nextFrame: async (): Promise<Frame> => ({ id: 1, timestampMs: 1, width: 100, height: 100, payload: null }) },
      reflexVision: vision,
      reasoner,
      input: { execute: async (nextAction) => void executed.push(nextAction) },
      clock: { now: () => 10 },
    });

    const result = await controller.tick();

    expect(result).toMatchObject({ accepted: true, executed: true });
    expect(executed).toEqual([action]);
  });

  it("blocks an action if the visual state remains uncertain", async () => {
    const controller = new ReflexController({
      goal: "Click a target.",
      frameSource: { nextFrame: async (): Promise<Frame> => ({ id: 1, timestampMs: 1, width: 100, height: 100, payload: null }) },
      reflexVision: {
        observe: async () => ({
          frameId: 1,
          rois: [],
          objects: [{ id: "unknown", label: "unknown", bounds: { x: 0, y: 0, width: 1, height: 1 }, confidence: 0.3 }],
          uncertainty: 0.9,
          changed: true,
          events: ["unknown_scene"],
        }),
      },
      reasoner: {
        reason: async () => ({
          sceneLabel: "uncertain",
          proposedRois: [],
          action: { ...action, targetObjectId: "unknown" },
          confidence: 0.1,
          needUserConfirmation: false,
          explanation: "Uncertain target.",
        }),
      },
      input: { execute: async () => { throw new Error("Should not execute"); } },
      clock: { now: () => 10 },
    });

    const result = await controller.tick();

    expect(result).toMatchObject({ accepted: false, executed: false });
    expect(result?.message).toContain("uncertain");
  });
});
