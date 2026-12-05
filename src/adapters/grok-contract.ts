/**
 * The wire contract between the Grok Vision reasoner and this package.
 *
 * The model is asked for one strict JSON object. Everything it returns is
 * untrusted: this module validates it, drops anything that cannot be checked
 * against the current observation, and never upgrades the model's own risk or
 * confirmation claims.
 */
import type { DetectedObject, PlannedAction, Roi, ReasoningRequest } from "../types.js";
import type { NormalizedEvidence } from "./grok-evidence.js";

export const GROK_RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sceneLabel", "confidence", "needUserConfirmation", "explanation", "proposedRois"],
  properties: {
    sceneLabel: { type: "string", minLength: 1, maxLength: 80 },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    needUserConfirmation: { type: "boolean" },
    explanation: { type: "string", minLength: 1, maxLength: 1000 },
    proposedRois: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "purpose", "rect"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 64 },
          purpose: { type: "string", minLength: 1, maxLength: 200 },
          expiresInMs: { type: "number", minimum: 1, maximum: 600000 },
          rect: {
            type: "object",
            additionalProperties: false,
            required: ["x", "y", "width", "height"],
            properties: {
              x: { type: "number", minimum: 0 },
              y: { type: "number", minimum: 0 },
              width: { type: "number", minimum: 1 },
              height: { type: "number", minimum: 1 },
            },
          },
        },
      },
    },
    action: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "risk", "reason"],
          properties: {
            kind: { type: "string", enum: ["click", "move", "key", "wait", "stop"] },
            risk: { type: "string", enum: ["low", "medium", "high"] },
            reason: { type: "string", minLength: 1, maxLength: 500 },
            targetObjectId: { type: "string", minLength: 1, maxLength: 128 },
            expectedEvent: { type: "string", minLength: 1, maxLength: 120 },
            key: { type: "string", minLength: 1, maxLength: 64 },
            point: {
              type: "object",
              additionalProperties: false,
              required: ["x", "y"],
              properties: { x: { type: "number" }, y: { type: "number" } },
            },
          },
        },
      ],
    },
  },
} as const;

export class GrokContractError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GrokContractError";
  }
}

export interface GrokPlan {
  readonly sceneLabel: string;
  readonly confidence: number;
  readonly needUserConfirmation: boolean;
  readonly explanation: string;
  readonly proposedRois: readonly Omit<Roi, "source">[];
  readonly action?: PlannedAction;
  /** Everything the adapter refused to pass through, for the explanation line. */
  readonly issues: readonly string[];
}

export interface GrokPlanContext {
  readonly objects: readonly DetectedObject[];
  readonly frameBounds?: { readonly width: number; readonly height: number };
  /** Clock used to turn the model's relative ROI lifetime into an absolute expiry. */
  readonly now: number;
}

const actionKinds: readonly PlannedAction["kind"][] = ["click", "move", "key", "wait", "stop"];
const riskLevels: readonly PlannedAction["risk"][] = ["low", "medium", "high"];

/** Parses and validates one model response. Throws when the envelope itself is unusable. */
export function parseGrokPlan(raw: string, context: GrokPlanContext): GrokPlan {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFence(raw));
  } catch (error) {
    throw new GrokContractError(`Response is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new GrokContractError("Response is not a JSON object.");

  const sceneLabel = requireString(parsed["sceneLabel"], "sceneLabel", 80);
  const confidence = requireUnitNumber(parsed["confidence"], "confidence");
  const needUserConfirmation = parsed["needUserConfirmation"];
  if (typeof needUserConfirmation !== "boolean") throw new GrokContractError("needUserConfirmation must be a boolean.");
  const explanation = requireString(parsed["explanation"], "explanation", 1000);

  const issues: string[] = [];
  const proposedRois = parseRois(parsed["proposedRois"], context, issues);
  const action = parseAction(parsed["action"], context, issues);

  const base = {
    sceneLabel,
    confidence,
    needUserConfirmation,
    explanation,
    proposedRois,
    issues,
  };
  return action === undefined ? base : { ...base, action };
}

function parseRois(value: unknown, context: GrokPlanContext, issues: string[]): readonly Omit<Roi, "source">[] {
  if (!Array.isArray(value)) {
    issues.push("proposedRois was ignored because it is not an array.");
    return [];
  }
  const rois: Omit<Roi, "source">[] = [];
  const seen = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    if (rois.length >= 6) {
      issues.push(`ROI ${index} dropped: at most 6 ROIs are accepted.`);
      continue;
    }
    if (!isRecord(candidate)) {
      issues.push(`ROI ${index} dropped: not an object.`);
      continue;
    }
    const id = typeof candidate["id"] === "string" ? candidate["id"].trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)) {
      issues.push(`ROI ${index} dropped: id '${id}' is not a safe identifier.`);
      continue;
    }
    if (seen.has(id)) {
      issues.push(`ROI ${index} dropped: duplicate id '${id}'.`);
      continue;
    }
    const purpose = typeof candidate["purpose"] === "string" ? candidate["purpose"].trim().slice(0, 200) : "";
    if (purpose.length === 0) {
      issues.push(`ROI '${id}' dropped: purpose is empty.`);
      continue;
    }
    const rect = parseRect(candidate["rect"]);
    if (rect === undefined || !fitsFrame(rect, context.frameBounds)) {
      issues.push(`ROI '${id}' dropped: rect is not a valid region inside the frame.`);
      continue;
    }
    const expiresInMs = candidate["expiresInMs"];
    const roi: Omit<Roi, "source"> = {
      id,
      purpose,
      rect,
      // `expiresAtMs` is an absolute timestamp in Roi; the model speaks in relative ms.
      ...(typeof expiresInMs === "number" && Number.isFinite(expiresInMs) && expiresInMs > 0
        ? { expiresAtMs: context.now + Math.min(expiresInMs, 600000) }
        : {}),
    };
    seen.add(id);
    rois.push(roi);
  }
  return rois;
}

function parseAction(value: unknown, context: GrokPlanContext, issues: string[]): PlannedAction | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    issues.push("action dropped: it is not an object.");
    return undefined;
  }

  const kind = value["kind"];
  if (!actionKinds.includes(kind as PlannedAction["kind"])) {
    issues.push("action dropped: unknown kind.");
    return undefined;
  }
  const risk = value["risk"];
  if (!riskLevels.includes(risk as PlannedAction["risk"])) {
    issues.push("action dropped: risk must be low, medium or high.");
    return undefined;
  }
  const reason = typeof value["reason"] === "string" ? value["reason"].trim() : "";
  if (reason.length === 0) {
    issues.push("action dropped: reason is empty.");
    return undefined;
  }

  const targetObjectId = typeof value["targetObjectId"] === "string" ? value["targetObjectId"].trim() : undefined;
  if (targetObjectId !== undefined && !context.objects.some((object) => object.id === targetObjectId)) {
    issues.push(`action dropped: target '${targetObjectId}' is not in the current observation.`);
    return undefined;
  }

  const point = parsePoint(value["point"]);
  if (value["point"] !== undefined && point === undefined) {
    issues.push("action dropped: point is malformed.");
    return undefined;
  }
  if (point !== undefined && !fitsFrame(point, context.frameBounds)) {
    issues.push("action dropped: point is outside the known frame bounds.");
    return undefined;
  }

  const key = typeof value["key"] === "string" ? value["key"].trim().slice(0, 64) : undefined;
  if (kind === "click" || kind === "move") {
    if (targetObjectId === undefined && point === undefined) {
      issues.push("action dropped: click/move needs a known target object or a point.");
      return undefined;
    }
  }
  if (kind === "key" && (key === undefined || key.length === 0)) {
    issues.push("action dropped: key action needs a key.");
    return undefined;
  }

  const expectedEvent = typeof value["expectedEvent"] === "string" ? value["expectedEvent"].trim().slice(0, 120) : undefined;
  // A stable id keeps the gate's repeated-action limit meaningful across ticks.
  const pointAnchor = point === undefined ? undefined : `${Math.round(point.x)}x${Math.round(point.y)}`;
  const anchor = targetObjectId ?? pointAnchor ?? key ?? "none";

  return {
    id: `grok:${kind}:${sanitize(anchor)}`,
    kind: kind as PlannedAction["kind"],
    risk: risk as PlannedAction["risk"],
    reason: reason.slice(0, 500),
    ...(targetObjectId === undefined ? {} : { targetObjectId }),
    ...(point === undefined ? {} : { point }),
    ...(key === undefined ? {} : { key }),
    ...(expectedEvent === undefined ? {} : { expectedEvent }),
  };
}

function parseRect(value: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (!isRecord(value)) return undefined;
  const x = finiteNumber(value["x"]);
  const y = finiteNumber(value["y"]);
  const width = finiteNumber(value["width"]);
  const height = finiteNumber(value["height"]);
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined;
  if (x < 0 || y < 0 || width <= 0 || height <= 0) return undefined;
  return { x, y, width, height };
}

function parsePoint(value: unknown): { x: number; y: number } | undefined {
  if (!isRecord(value)) return undefined;
  const x = finiteNumber(value["x"]);
  const y = finiteNumber(value["y"]);
  if (x === undefined || y === undefined) return undefined;
  return { x, y };
}

function fitsFrame(
  value: { readonly x: number; readonly y: number; readonly width?: number; readonly height?: number },
  bounds: { readonly width: number; readonly height: number } | undefined,
): boolean {
  if (value.x < 0 || value.y < 0) return false;
  if (bounds === undefined) return true;
  const width = value.width ?? 0;
  const height = value.height ?? 0;
  return value.x + width <= bounds.width && value.y + height <= bounds.height;
}

function requireString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw new GrokContractError(`${field} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new GrokContractError(`${field} must not be empty.`);
  return trimmed.slice(0, maxLength);
}

function requireUnitNumber(value: unknown, field: string): number {
  const parsed = finiteNumber(value);
  if (parsed === undefined || parsed < 0 || parsed > 1) throw new GrokContractError(`${field} must be a number between 0 and 1.`);
  return parsed;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 64);
}

function stripCodeFence(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const withoutOpening = trimmed.replace(/^```[a-zA-Z0-9]*\s*/, "");
  return withoutOpening.replace(/```\s*$/, "").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildGrokSystemPrompt(): string {
  return [
    "You are the high-level visual reasoner inside roi-reflex-controller, a guarded desktop control loop.",
    "You receive a goal, the current screen state from a fast reflex vision layer, recent action results, and optionally one or more screenshots or ROI crops.",
    "Return exactly one JSON object and nothing else.",
    "Rules:",
    "- Base every claim on the images and state given. Do not invent text, windows, objects or object ids that are not listed in the observation.",
    "- proposedRois are small screen regions worth tracking next, in the full-frame pixel coordinate space.",
    "- Propose at most one action. Prefer wait or no action over a guess when the evidence is weak.",
    "- targetObjectId must be an id from the observation objects list. Otherwise use point coordinates inside the frame, or return no action.",
    "- Never lower the risk of an action. Mark destructive, irreversible, purchase, send, delete or permission-changing steps as high risk and set needUserConfirmation to true.",
    "- confidence is your own confidence, from 0 to 1, that the returned scene label and action are correct for the goal.",
    "- explanation is one or two short sentences for a human operator.",
  ].join("\n");
}

export function buildGrokUserPrompt(request: ReasoningRequest, evidence: NormalizedEvidence): string {
  const { state, observation } = request;
  const lines: string[] = [];

  lines.push("GOAL", request.goal, "");
  lines.push("CURRENT STATE");
  lines.push(`label=${state.label} version=${state.version} uncertainty=${round(state.uncertainty)}${state.lastEvent === undefined ? "" : ` lastEvent=${state.lastEvent}`}`);
  lines.push("");
  lines.push(`OBSERVATION frame=${observation.frameId} changed=${observation.changed} uncertainty=${round(observation.uncertainty)}`);
  lines.push(`events=${observation.events.length === 0 ? "(none)" : observation.events.join(", ")}`);

  lines.push("objects:");
  if (observation.objects.length === 0) lines.push("- (none detected)");
  for (const object of observation.objects.slice(0, 40)) {
    const attributes = object.attributes === undefined ? "" : ` attributes=${JSON.stringify(object.attributes)}`;
    lines.push(
      `- id=${object.id} label=${object.label} rect=${object.bounds.x},${object.bounds.y} ${object.bounds.width}x${object.bounds.height} confidence=${round(object.confidence)}${attributes}`,
    );
  }

  lines.push("rois:");
  if (observation.rois.length === 0) lines.push("- (none active)");
  for (const roi of observation.rois.slice(0, 20)) {
    lines.push(`- id=${roi.id} purpose=${roi.purpose} rect=${roi.rect.x},${roi.rect.y} ${roi.rect.width}x${roi.rect.height} source=${roi.source}`);
  }

  const recent = request.recentActions.slice(-5);
  lines.push("", "RECENT ACTIONS (oldest first)");
  if (recent.length === 0) lines.push("- (none)");
  for (const result of recent) {
    lines.push(`- ${result.actionId} accepted=${result.accepted} executed=${result.executed}: ${result.message}`);
  }

  lines.push("", "EVIDENCE");
  if (evidence.frameBounds === undefined) lines.push("frame bounds=(unknown)");
  else lines.push(`frame bounds=${evidence.frameBounds.width}x${evidence.frameBounds.height}`);
  lines.push(`images=${evidence.images.length}`);
  for (const image of evidence.images) lines.push(`- ${image.label} (${image.detail})`);
  for (const note of evidence.notes) lines.push(`note: ${note}`);

  lines.push("", "Return the JSON object now.");
  return lines.join("\n");
}

function round(value: number): string {
  return value.toFixed(2);
}
