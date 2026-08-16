import { ReflexController, type Frame, type PlannedAction } from "../src/index.js";

const targetAction: PlannedAction = {
  id: "click-blue-circle",
  kind: "click",
  targetObjectId: "blue-circle",
  risk: "low",
  reason: "The tracked blue circle is stable.",
  expectedEvent: "target_selected",
};

const controller = new ReflexController({
  goal: "Click the blue circle when it is stable.",
  frameSource: {
    async nextFrame(): Promise<Frame> {
      return { id: 1, timestampMs: Date.now(), width: 1280, height: 720, payload: { synthetic: true } };
    },
  },
  reflexVision: {
    async observe(frame) {
      return {
        frameId: frame.id,
        rois: [],
        objects: [{
          id: "blue-circle",
          label: "blue_circle",
          bounds: { x: 612, y: 340, width: 48, height: 48 },
          confidence: 0.98,
          velocity: { x: 0, y: 0 },
        }],
        uncertainty: 0.02,
        changed: true,
        events: ["target_stable"],
      };
    },
  },
  reflexPolicy: {
    propose: () => targetAction,
  },
  input: {
    async execute(action) {
      console.log(`Approved synthetic input: ${action.kind} on ${action.targetObjectId}`);
    },
  },
});

await controller.tick();
