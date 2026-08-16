import { ActionGate, conservativeSafetyPolicy, type SafetyPolicy } from "./safety.js";
import { RoiRegistry, StateStore } from "./state.js";
import type {
  ActionResult,
  Clock,
  ControllerEvent,
  FrameSource,
  HighLevelReasoner,
  InputExecutor,
  PlannedAction,
  ReflexObservation,
  ReflexVision,
  ReflexPolicy,
  Roi,
  ScreenState,
  UserConfirmation,
} from "./types.js";

export interface ReflexControllerOptions {
  readonly goal: string;
  readonly frameSource: FrameSource;
  readonly reflexVision: ReflexVision;
  readonly reflexPolicy?: ReflexPolicy;
  readonly input: InputExecutor;
  readonly reasoner?: HighLevelReasoner;
  readonly confirmation?: UserConfirmation;
  readonly initialRois?: readonly Roi[];
  readonly safetyPolicy?: SafetyPolicy;
  readonly trackerTtlMs?: number;
  readonly maxHistory?: number;
  readonly clock?: Clock;
  readonly onEvent?: (event: ControllerEvent) => void;
}

const systemClock: Clock = { now: () => Date.now() };

/**
 * Runs one fast visual loop at a time. The controller intentionally never
 * queues an unbounded number of frames: fresh state is more valuable than stale
 * state for UI control.
 */
export class ReflexController {
  private readonly rois: RoiRegistry;
  private readonly state = new StateStore();
  private readonly gate: ActionGate;
  private readonly history: ActionResult[] = [];
  private readonly clock: Clock;
  private stopped = false;

  public constructor(private readonly options: ReflexControllerOptions) {
    this.rois = new RoiRegistry(options.initialRois);
    this.gate = new ActionGate(options.safetyPolicy ?? conservativeSafetyPolicy);
    this.clock = options.clock ?? systemClock;
  }

  public getState(): ScreenState {
    return this.state.snapshot();
  }

  public stop(reason = "Stopped by caller."): void {
    this.stopped = true;
    this.emit("stopped", reason);
  }

  /** Captures, observes, decides and optionally executes exactly one control loop. */
  public async tick(): Promise<ActionResult | undefined> {
    if (this.stopped) return undefined;

    const frame = await this.options.frameSource.nextFrame();
    const observation = await this.options.reflexVision.observe(frame, this.rois.active(this.clock.now()));
    const state = this.state.applyObservation(observation);
    this.rois.trackedFrom(observation.objects, this.clock.now(), this.options.trackerTtlMs ?? 800);
    this.emit("observation", `Observed frame ${frame.id}.`);

    const reflexAction = this.options.reflexPolicy?.propose(observation, state);
    const forcedReasoning = this.shouldReason(observation);
    if (reflexAction !== undefined && !forcedReasoning) {
      return this.act(reflexAction, state, false);
    }

    const needReasoning = forcedReasoning || reflexAction === undefined;
    if (!needReasoning || this.options.reasoner === undefined) return undefined;

    this.emit("reasoning-requested", "Escalating an uncertain or novel screen state.");
    const response = await this.options.reasoner.reason({
      goal: this.options.goal,
      state,
      observation,
      recentActions: this.history,
      evidence: frame.payload,
    });

    this.rois.merge(response.proposedRois.map((roi) => ({ ...roi, source: "reasoned" as const })));
    const updated = this.state.applyScene(response.sceneLabel, response.confidence);
    this.emit("reasoning-completed", response.explanation, response.action);

    if (response.action === undefined) return undefined;
    return this.act(response.action, updated, response.needUserConfirmation);
  }

  private shouldReason(observation: ReflexObservation): boolean {
    return (
      observation.uncertainty > 0.2 ||
      observation.events.some((event) => event === "unknown_scene" || event === "action_failed" || event === "layout_changed")
    );
  }

  private async act(action: PlannedAction, state: ScreenState, modelRequestsConfirmation: boolean): Promise<ActionResult> {
    if (modelRequestsConfirmation) {
      const accepted = await this.confirm(`Model requested confirmation: ${action.reason}`);
      if (!accepted) return this.record(action, false, false, "User declined the model-requested action.");
    }

    const decision = this.gate.evaluate(action, state);
    if (decision.requiresConfirmation) {
      const accepted = await this.confirm(decision.reason);
      if (!accepted) return this.record(action, false, false, "User declined the gated action.");
    } else if (!decision.allow) {
      this.emit("action-blocked", decision.reason, action);
      return this.record(action, false, false, decision.reason);
    }

    await this.options.input.execute(action);
    this.gate.record(action);
    this.emit("action-executed", `Executed ${action.kind}.`, action);
    return this.record(action, true, true, "Action executed; visual verification happens on the next tick.");
  }

  private async confirm(summary: string): Promise<boolean> {
    return this.options.confirmation?.confirm(summary) ?? false;
  }

  private record(action: PlannedAction, accepted: boolean, executed: boolean, message: string): ActionResult {
    const result: ActionResult = {
      actionId: action.id,
      accepted,
      executed,
      timestampMs: this.clock.now(),
      message,
    };
    this.history.push(result);
    const maxHistory = this.options.maxHistory ?? 20;
    if (this.history.length > maxHistory) this.history.splice(0, this.history.length - maxHistory);
    return result;
  }

  private emit(type: ControllerEvent["type"], message: string, action?: PlannedAction): void {
    this.options.onEvent?.({
      type,
      message,
      state: this.state.snapshot(),
      ...(action === undefined ? {} : { action }),
    });
  }
}
