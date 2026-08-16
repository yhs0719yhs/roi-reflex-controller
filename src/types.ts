export type Milliseconds = number;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Frame {
  readonly id: number;
  readonly timestampMs: Milliseconds;
  readonly width: number;
  readonly height: number;
  /** Adapter-owned image or GPU texture payload. The core never copies it. */
  readonly payload: unknown;
}

export interface Roi {
  readonly id: string;
  readonly rect: Rect;
  readonly purpose: string;
  readonly source: "fixed" | "dynamic" | "tracked" | "reasoned";
  readonly expiresAtMs?: Milliseconds;
}

export interface DetectedObject {
  readonly id: string;
  readonly label: string;
  readonly bounds: Rect;
  readonly confidence: number;
  readonly velocity?: Point;
  readonly attributes?: Readonly<Record<string, string | number | boolean>>;
}

export interface ReflexObservation {
  readonly frameId: number;
  readonly rois: readonly Roi[];
  readonly objects: readonly DetectedObject[];
  /** 0 is fully certain; 1 means the observation cannot be trusted. */
  readonly uncertainty: number;
  readonly changed: boolean;
  readonly events: readonly string[];
}

export type ActionKind = "click" | "move" | "key" | "wait" | "stop";

export interface PlannedAction {
  readonly id: string;
  readonly kind: ActionKind;
  readonly targetObjectId?: string;
  readonly point?: Point;
  readonly key?: string;
  readonly expectedEvent?: string;
  readonly risk: "low" | "medium" | "high";
  readonly reason: string;
}

export interface ScreenState {
  readonly label: string;
  readonly version: number;
  readonly objects: readonly DetectedObject[];
  readonly uncertainty: number;
  readonly lastEvent?: string;
}

export interface ReasoningRequest {
  readonly goal: string;
  readonly state: ScreenState;
  readonly observation: ReflexObservation;
  readonly recentActions: readonly ActionResult[];
  /** Adapter may use this to attach key-frame and ROI image crops. */
  readonly evidence: unknown;
}

export interface ReasoningResponse {
  readonly sceneLabel: string;
  readonly proposedRois: readonly Omit<Roi, "source">[];
  readonly action?: PlannedAction;
  readonly expectedEvent?: string;
  readonly confidence: number;
  readonly needUserConfirmation: boolean;
  readonly explanation: string;
}

export interface ActionResult {
  readonly actionId: string;
  readonly accepted: boolean;
  readonly executed: boolean;
  readonly timestampMs: Milliseconds;
  readonly message: string;
}

export interface FrameSource {
  nextFrame(): Promise<Frame>;
}

/**
 * Implement this port with Windows.Graphics.Capture + GPU preprocessing for
 * production use. A CPU screenshot adapter can be used for a prototype.
 */
export interface ReflexVision {
  observe(frame: Frame, rois: readonly Roi[]): Promise<ReflexObservation>;
}

/** A low-frequency VLM or app-specific planner. */
/**
 * Deterministic or compact model policy used on the fast path. It must only
 * return actions that can be justified from the current observation.
 */
export interface ReflexPolicy {
  propose(observation: ReflexObservation, state: ScreenState): PlannedAction | undefined;
}

export interface HighLevelReasoner {
  reason(request: ReasoningRequest): Promise<ReasoningResponse>;
}

/**
 * Implement this port with an approved local Windows input bridge. Input must
 * not be sent to an unverified or unexpected foreground window.
 */
export interface InputExecutor {
  execute(action: PlannedAction): Promise<void>;
}

export interface Clock {
  now(): Milliseconds;
}

export interface UserConfirmation {
  confirm(summary: string): Promise<boolean>;
}

export interface ControllerEvent {
  readonly type:
    | "observation"
    | "reasoning-requested"
    | "reasoning-completed"
    | "action-blocked"
    | "action-executed"
    | "stopped";
  readonly message: string;
  readonly state: ScreenState;
  readonly action?: PlannedAction;
}
