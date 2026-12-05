/**
 * Grok Vision demo: the reflex layer cannot classify a synthetic dialog, so the
 * controller escalates one key frame to Grok and lets the safety gate decide
 * whether the proposed action may run.
 *
 *   XAI_API_KEY=... npx --yes tsx examples/grok-vision-reasoner.ts
 *
 * Nothing leaves this machine except the encoded frame and the state summary in
 * the request. The example needs no Windows host and sends no real input.
 */
import {
  GrokHighLevelReasoner,
  ReflexController,
  type Frame,
  type GrokVisionEvidence,
  type ReflexObservation,
} from "../src/index.js";
import { renderSyntheticDialogPng } from "./synthetic-blue-dialog.js";

const frameWidth = 480;
const frameHeight = 360;

const apiKey = process.env["XAI_API_KEY"];
if (apiKey === undefined || apiKey.length === 0) {
  console.error(
    [
      "XAI_API_KEY is not set.",
      "",
      "Create a key at https://console.x.ai, then run:",
      "  XAI_API_KEY=... npx --yes tsx examples/grok-vision-reasoner.ts",
      "",
      "Optional: XAI_MODEL=grok-4.7 to override the default model.",
    ].join("\n"),
  );
  process.exit(1);
}

const png = renderSyntheticDialogPng(frameWidth, frameHeight);

const evidence: GrokVisionEvidence = {
  images: [{ label: "full_frame", mediaType: "image/png", dataBase64: png.toString("base64"), detail: "high" }],
  frameWidth,
  frameHeight,
  notes: ["Synthetic application dialog captured by the demo FrameSource."],
};

const model = process.env["XAI_MODEL"];
const baseUrl = process.env["XAI_BASE_URL"];
const reasoner = new GrokHighLevelReasoner({
  ...(model === undefined ? {} : { model }),
  ...(baseUrl === undefined ? {} : { baseUrl }),
});

const observation: Omit<ReflexObservation, "frameId"> = {
  rois: [],
  objects: [
    {
      id: "unclassified-shape-1",
      label: "unclassified_shape",
      bounds: { x: 186, y: 130, width: 108, height: 108 },
      confidence: 0.44,
    },
  ],
  uncertainty: 0.62,
  changed: true,
  events: ["unknown_scene", "action_failed"],
};

const controller = new ReflexController({
  goal: "Click the blue OK button in the dialog, but only if you can see it clearly.",
  frameSource: {
    async nextFrame(): Promise<Frame> {
      return { id: 1, timestampMs: Date.now(), width: frameWidth, height: frameHeight, payload: evidence };
    },
  },
  reflexVision: {
    async observe(frame) {
      return { ...observation, frameId: frame.id };
    },
  },
  reasoner,
  input: {
    async execute(action) {
      console.log(`[input] would execute ${action.kind} on ${action.targetObjectId ?? "point"} (${action.reason})`);
    },
  },
  onEvent: (event) => console.log(`[event] ${event.type}: ${event.message}`),
});

const result = await controller.tick();

console.log("");
console.log("scene state:", JSON.stringify(controller.getState()));
console.log("tick result:", JSON.stringify(result));
if (result === undefined) {
  console.log("No action ran. That is the expected outcome when Grok abstains or the gate blocks the plan.");
}
const lastError = reasoner.getLastError();
if (lastError !== undefined) console.log(`last error: ${lastError.code} - ${lastError.message}`);
