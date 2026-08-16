import type { DetectedObject, Milliseconds, ReflexObservation, Roi, ScreenState } from "./types.js";

export class RoiRegistry {
  private readonly entries = new Map<string, Roi>();

  public constructor(initialRois: readonly Roi[] = []) {
    for (const roi of initialRois) this.entries.set(roi.id, roi);
  }

  public active(now: Milliseconds): readonly Roi[] {
    for (const [id, roi] of this.entries) {
      if (roi.expiresAtMs !== undefined && roi.expiresAtMs <= now) this.entries.delete(id);
    }
    return [...this.entries.values()];
  }

  public merge(rois: readonly Roi[]): void {
    for (const roi of rois) this.entries.set(roi.id, roi);
  }

  public trackedFrom(objects: readonly DetectedObject[], now: Milliseconds, ttlMs: Milliseconds): void {
    for (const object of objects) {
      if (object.confidence < 0.8) continue;
      this.entries.set(`tracked:${object.id}`, {
        id: `tracked:${object.id}`,
        rect: object.bounds,
        purpose: `track:${object.label}`,
        source: "tracked",
        expiresAtMs: now + ttlMs,
      });
    }
  }
}

export class StateStore {
  private current: ScreenState = {
    label: "uninitialized",
    version: 0,
    objects: [],
    uncertainty: 1,
  };

  public snapshot(): ScreenState {
    return this.current;
  }

  public applyObservation(observation: ReflexObservation): ScreenState {
    this.current = {
      label: this.current.label,
      version: this.current.version + 1,
      objects: observation.objects,
      uncertainty: clamp01(observation.uncertainty),
      ...(observation.events.length > 0 ? { lastEvent: observation.events[observation.events.length - 1] } : {}),
    };
    return this.current;
  }

  public applyScene(label: string, confidence: number): ScreenState {
    this.current = {
      ...this.current,
      label,
      version: this.current.version + 1,
      uncertainty: clamp01(1 - confidence),
    };
    return this.current;
  }
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
