import { describe, expect, it } from "vitest";
import {
  GrokHighLevelReasoner,
  GrokReasonerError,
  ReflexController,
  type Frame,
  type GrokVisionEvidence,
  type PlannedAction,
  type ReasoningRequest,
} from "../src/index.js";

const objects = [
  {
    id: "ok-button",
    label: "blue_button",
    bounds: { x: 840, y: 520, width: 92, height: 48 },
    confidence: 0.42,
  },
] as const;

function makeRequest(overrides: { evidence?: unknown; objects?: ReasoningRequest["state"]["objects"] } = {}): ReasoningRequest {
  const stateObjects = overrides.objects ?? objects;
  return {
    goal: "Click the blue OK button in the dialog.",
    state: { label: "uninitialized", version: 1, objects: stateObjects, uncertainty: 0.55, lastEvent: "unknown_scene" },
    observation: {
      frameId: 12,
      rois: [{ id: "toolbar", purpose: "watch the toolbar icons", rect: { x: 0, y: 0, width: 1920, height: 48 }, source: "fixed" }],
      objects: stateObjects,
      uncertainty: 0.55,
      changed: true,
      events: ["unknown_scene"],
    },
    recentActions: [
      { actionId: "click-1", accepted: false, executed: false, timestampMs: 900, message: "Target object confidence is below policy." },
    ],
    evidence: "evidence" in overrides ? overrides.evidence : syntheticEvidence(),
  };
}

function syntheticEvidence(): GrokVisionEvidence {
  return {
    images: [{ label: "full_frame", mediaType: "image/png", dataBase64: "iVBORw0KGgo=", detail: "high" }],
    frameWidth: 1920,
    frameHeight: 1080,
    notes: ["Synthetic test frame."],
  };
}

function completion(content: string): Response {
  return new Response(
    JSON.stringify({ id: "chatcmpl-test", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const planJson = JSON.stringify({
  sceneLabel: "dialog_with_blue_button",
  confidence: 0.86,
  needUserConfirmation: false,
  explanation: "A dialog with a blue OK button is visible.",
  proposedRois: [
    { id: "dialog:ok", purpose: "track the OK button", rect: { x: 800, y: 480, width: 180, height: 140 }, expiresInMs: 30_000 },
  ],
  action: { kind: "click", targetObjectId: "ok-button", risk: "low", reason: "The OK button is stable.", expectedEvent: "dialog_closed" },
});

describe("GrokHighLevelReasoner request payload", () => {
  it("posts images, goal, observation and failure context to xAI chat completions", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return completion(planJson);
    };

    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", model: "grok-test", fetch: fetchImpl, now: () => 1_000 });
    await reasoner.reason(makeRequest());

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.x.ai/v1/chat/completions");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer test-key", "content-type": "application/json" });

    const body = JSON.parse(String(calls[0]?.init.body)) as {
      model: string;
      stream: boolean;
      response_format: { type: string };
      messages: { role: string; content: unknown }[];
    };
    expect(body.model).toBe("grok-test");
    expect(body.stream).toBe(false);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.messages[0]?.role).toBe("system");
    expect(String(body.messages[0]?.content)).toContain("JSON");

    const userContent = body.messages[1]?.content;
    expect(Array.isArray(userContent)).toBe(true);
    const parts = userContent as { type: string; text?: string; image_url?: { url: string; detail: string } }[];
    expect(parts[0]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" } });
    const text = parts[1]?.text ?? "";
    expect(text).toContain("Click the blue OK button");
    expect(text).toContain("id=ok-button");
    expect(text).toContain("unknown_scene");
    expect(text).toContain("Target object confidence is below policy.");
    expect(text).toContain("Synthetic test frame.");
    expect(text).toContain("frame bounds=1920x1080");
    expect(text).toContain("id=toolbar purpose=watch the toolbar icons");
  });

  it("sends text only when the frame carries no usable evidence", async () => {
    let body: { messages: { content: unknown }[] } | undefined;
    const fetchImpl: typeof fetch = async (_input, init) => {
      body = JSON.parse(String(init?.body)) as typeof body;
      return completion(planJson);
    };

    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl });
    await reasoner.reason(makeRequest({ evidence: null }));

    const content = body?.messages[1]?.content;
    expect(typeof content).toBe("string");
    expect(String(content)).toContain("No image evidence was supplied");
  });
});

describe("GrokHighLevelReasoner response handling", () => {
  it("parses a fenced JSON plan into a validated ReasoningResponse", async () => {
    const fetchImpl: typeof fetch = async () => completion(`\`\`\`json\n${planJson}\n\`\`\``);
    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl, now: () => 1_000 });

    const response = await reasoner.reason(makeRequest());

    expect(response.sceneLabel).toBe("dialog_with_blue_button");
    expect(response.confidence).toBeCloseTo(0.86);
    expect(response.needUserConfirmation).toBe(false);
    expect(response.action).toEqual({
      id: "grok:click:ok-button",
      kind: "click",
      targetObjectId: "ok-button",
      risk: "low",
      reason: "The OK button is stable.",
      expectedEvent: "dialog_closed",
    });
    expect(response.proposedRois).toEqual([
      { id: "dialog:ok", purpose: "track the OK button", rect: { x: 800, y: 480, width: 180, height: 140 }, expiresAtMs: 31_000 },
    ]);
  });

  it("abstains with zero confidence when the model returns non-JSON", async () => {
    const errors: GrokReasonerError[] = [];
    const fetchImpl: typeof fetch = async () => completion("I cannot see any dialog in this screenshot.");
    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl, onError: (error) => void errors.push(error) });

    const response = await reasoner.reason(makeRequest());

    expect(response.confidence).toBe(0);
    expect(response.action).toBeUndefined();
    expect(response.proposedRois).toEqual([]);
    expect(response.sceneLabel).toBe("uninitialized");
    expect(response.explanation).toContain("no usable plan");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("invalid_response");
  });

  it("abstains when the JSON violates the contract", async () => {
    const invalid = JSON.stringify({ sceneLabel: "dialog", confidence: 2, needUserConfirmation: false, explanation: "x", proposedRois: [] });
    const fetchImpl: typeof fetch = async () => completion(invalid);
    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl });

    const response = await reasoner.reason(makeRequest());

    expect(response.confidence).toBe(0);
    expect(response.action).toBeUndefined();
    expect(response.explanation).toContain("confidence must be a number between 0 and 1");
  });

  it("drops an action whose target is not in the current observation", async () => {
    const hallucinated = JSON.stringify({
      sceneLabel: "dialog",
      confidence: 0.8,
      needUserConfirmation: false,
      explanation: "The cancel button is visible.",
      proposedRois: [],
      action: { kind: "click", targetObjectId: "cancel-button", risk: "low", reason: "Cancel is safe." },
    });
    const fetchImpl: typeof fetch = async () => completion(hallucinated);
    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl });

    const response = await reasoner.reason(makeRequest());

    expect(response.action).toBeUndefined();
    expect(response.confidence).toBeCloseTo(0.8);
    expect(response.explanation).toContain("not in the current observation");
  });

  it("drops an action whose point falls outside the known frame", async () => {
    const offscreen = JSON.stringify({
      sceneLabel: "dialog",
      confidence: 0.8,
      needUserConfirmation: false,
      explanation: "Click at the guessed position.",
      proposedRois: [],
      action: { kind: "click", point: { x: 5_000, y: 40 }, risk: "low", reason: "Guessed point." },
    });
    const fetchImpl: typeof fetch = async () => completion(offscreen);
    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl });

    const response = await reasoner.reason(makeRequest());

    expect(response.action).toBeUndefined();
    expect(response.explanation).toContain("outside the known frame bounds");
  });
});

describe("GrokHighLevelReasoner failure handling", () => {
  it("retries a 503 once before succeeding", async () => {
    let count = 0;
    const fetchImpl: typeof fetch = async () => {
      count += 1;
      return count === 1 ? new Response("upstream unavailable", { status: 503 }) : completion(planJson);
    };
    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl, retryDelayMs: 1 });

    const response = await reasoner.reason(makeRequest());

    expect(count).toBe(2);
    expect(response.confidence).toBeCloseTo(0.86);
  });

  it("does not retry an authentication failure, and abstains", async () => {
    let count = 0;
    const errors: GrokReasonerError[] = [];
    const fetchImpl: typeof fetch = async () => {
      count += 1;
      return new Response(JSON.stringify({ error: "invalid api key" }), { status: 401 });
    };
    const reasoner = new GrokHighLevelReasoner({ apiKey: "bad-key", fetch: fetchImpl, retryDelayMs: 1, onError: (error) => void errors.push(error) });

    const response = await reasoner.reason(makeRequest());

    expect(count).toBe(1);
    expect(response.confidence).toBe(0);
    expect(response.action).toBeUndefined();
    expect(errors[0]?.code).toBe("http_error");
    expect(errors[0]?.status).toBe(401);
  });

  it("aborts on timeout without retrying and reports a timeout", async () => {
    let count = 0;
    const errors: GrokReasonerError[] = [];
    const fetchImpl: typeof fetch = (_input, init) => {
      count += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
      });
    };
    const reasoner = new GrokHighLevelReasoner({
      apiKey: "test-key",
      fetch: fetchImpl,
      timeoutMs: 20,
      retryDelayMs: 1,
      onError: (error) => void errors.push(error),
    });

    const response = await reasoner.reason(makeRequest());

    expect(count).toBe(1);
    expect(response.confidence).toBe(0);
    expect(errors[0]?.code).toBe("timeout");
    expect(reasoner.getLastError()?.code).toBe("timeout");
  });

  it("throws the typed error when throwOnError is enabled", async () => {
    const fetchImpl: typeof fetch = async () => new Response("boom", { status: 500 });
    const reasoner = new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl, maxRetries: 0, throwOnError: true });

    await expect(reasoner.reason(makeRequest())).rejects.toBeInstanceOf(GrokReasonerError);
  });

  it("refuses to construct without an API key", () => {
    expect(() => new GrokHighLevelReasoner({ apiKey: "" })).toThrow(GrokReasonerError);
  });
});

describe("GrokHighLevelReasoner inside ReflexController", () => {
  it("executes a grounded plan through the safety gate with a stable action id", async () => {
    const confidentObjects = [
      { id: "ok-button", label: "blue_button", bounds: { x: 840, y: 520, width: 92, height: 48 }, confidence: 0.97 },
    ] as const;
    const fetchImpl: typeof fetch = async () => completion(planJson);
    const executed: PlannedAction[] = [];
    const controller = new ReflexController({
      goal: "Click the blue OK button in the dialog.",
      frameSource: {
        nextFrame: async (): Promise<Frame> => ({
          id: 12,
          timestampMs: 1_000,
          width: 1_920,
          height: 1_080,
          payload: syntheticEvidence(),
        }),
      },
      reflexVision: {
        observe: async (frame) => ({
          frameId: frame.id,
          rois: [],
          objects: confidentObjects,
          uncertainty: 0.55,
          changed: true,
          events: ["unknown_scene"],
        }),
      },
      reasoner: new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl, now: () => 1_000 }),
      input: { execute: async (action) => void executed.push(action) },
      clock: { now: () => 1_000 },
    });

    const first = await controller.tick();
    const second = await controller.tick();

    expect(first).toMatchObject({ accepted: true, executed: true });
    expect(second).toMatchObject({ accepted: true, executed: true });
    expect(executed).toHaveLength(2);
    expect(executed[0]?.id).toBe("grok:click:ok-button");
    expect(executed[1]?.id).toBe("grok:click:ok-button");
  });

  it("blocks input when Grok abstains", async () => {
    const fetchImpl: typeof fetch = async () => new Response("rate limited", { status: 429 });
    const controller = new ReflexController({
      goal: "Click the blue OK button.",
      frameSource: {
        nextFrame: async (): Promise<Frame> => ({ id: 1, timestampMs: 1_000, width: 1_920, height: 1_080, payload: syntheticEvidence() }),
      },
      reflexVision: {
        observe: async (frame) => ({
          frameId: frame.id,
          rois: [],
          objects,
          uncertainty: 0.55,
          changed: true,
          events: ["unknown_scene"],
        }),
      },
      reasoner: new GrokHighLevelReasoner({ apiKey: "test-key", fetch: fetchImpl, maxRetries: 0 }),
      input: { execute: async () => { throw new Error("Input must not run after an abstention."); } },
      clock: { now: () => 1_000 },
    });

    const result = await controller.tick();

    expect(result).toBeUndefined();
    expect(controller.getState().uncertainty).toBe(1);
  });
});
