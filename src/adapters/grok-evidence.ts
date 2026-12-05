/**
 * Vision evidence accepted by the Grok high-level reasoner.
 *
 * `ReflexController` passes `frame.payload` to `HighLevelReasoner.reason` as
 * `evidence`, so a `FrameSource` adapter that wants Grok to look at pixels must
 * expose this shape as its payload. The core never copies or encodes images;
 * this adapter only normalises and bounds them before a request is built.
 */

export type GrokImageDetail = "auto" | "low" | "high";

/** Media types accepted by the xAI image-understanding endpoints. */
export const grokImageMediaTypes = ["image/jpeg", "image/png", "image/webp", "image/x-icon"] as const;

export type GrokImageMediaType = (typeof grokImageMediaTypes)[number];

export interface GrokImageInput {
  /** Short label quoted to the model, for example `full_frame` or `roi:confirm-button`. */
  readonly label?: string;
  readonly mediaType: string;
  /** Base64 image bytes without the `data:` prefix. Exactly one of dataBase64/url. */
  readonly dataBase64?: string;
  /** Public https image URL. Exactly one of dataBase64/url. */
  readonly url?: string;
  readonly detail?: GrokImageDetail;
}

export interface GrokVisionEvidence {
  readonly images: readonly GrokImageInput[];
  /** Full frame size in pixels. When present, proposed points and ROIs are bounds-checked. */
  readonly frameWidth?: number;
  readonly frameHeight?: number;
  /** Free-form context about how the images were captured or cropped. */
  readonly notes?: readonly string[];
}

export interface GrokImageLimits {
  readonly maxImages: number;
  readonly maxImageBytes: number;
}

export interface NormalizedImage {
  readonly label: string;
  readonly url: string;
  readonly detail: GrokImageDetail;
}

export interface NormalizedEvidence {
  readonly images: readonly NormalizedImage[];
  readonly notes: readonly string[];
  readonly frameBounds?: { readonly width: number; readonly height: number };
}

export function isGrokVisionEvidence(value: unknown): value is GrokVisionEvidence {
  if (!isRecord(value)) return false;
  return Array.isArray(value["images"]);
}

/**
 * Validates and bounds adapter-supplied evidence. Anything unusable is dropped
 * and explained in `notes`; it never reaches the model as a guessed image.
 */
export function normalizeGrokEvidence(value: unknown, limits: GrokImageLimits): NormalizedEvidence {
  const notes: string[] = [];
  if (value === undefined || value === null) {
    return { images: [], notes: ["No image evidence was supplied; reason from the state summary only."] };
  }
  if (!isGrokVisionEvidence(value)) {
    return { images: [], notes: ["Evidence payload is not GrokVisionEvidence; only the state summary was sent."] };
  }

  const images: NormalizedImage[] = [];
  for (const [index, candidate] of value.images.entries()) {
    if (images.length >= limits.maxImages) {
      notes.push(`Image ${index} skipped: image limit of ${limits.maxImages} reached.`);
      continue;
    }
    if (!isRecord(candidate)) {
      notes.push(`Image ${index} skipped: not an image object.`);
      continue;
    }
    const label = typeof candidate["label"] === "string" && candidate["label"].length > 0 ? candidate["label"] : `image_${index}`;
    const mediaType = typeof candidate["mediaType"] === "string" ? candidate["mediaType"].toLowerCase() : "";
    if (!isSupportedMediaType(mediaType)) {
      notes.push(`Image ${index} skipped: unsupported media type '${mediaType || "unknown"}'.`);
      continue;
    }
    const detail = candidate["detail"];
    const resolvedDetail: GrokImageDetail = detail === "low" || detail === "high" || detail === "auto" ? detail : "auto";

    const data = candidate["dataBase64"];
    const url = candidate["url"];
    if (typeof data === "string" && data.length > 0) {
      const bytes = approximateBase64Bytes(data);
      if (bytes > limits.maxImageBytes) {
        notes.push(`Image ${index} skipped: ${bytes} bytes exceeds the ${limits.maxImageBytes} byte limit.`);
        continue;
      }
      images.push({ label, detail: resolvedDetail, url: `data:${mediaType};base64,${data}` });
      continue;
    }
    if (typeof url === "string" && url.startsWith("https://")) {
      images.push({ label, detail: resolvedDetail, url });
      continue;
    }
    notes.push(`Image ${index} skipped: needs base64 data or an https URL.`);
  }

  if (images.length === 0) notes.push("No usable images were supplied; reason from the state summary only.");

  const width = typeof value.frameWidth === "number" && Number.isFinite(value.frameWidth) && value.frameWidth > 0 ? value.frameWidth : undefined;
  const height = typeof value.frameHeight === "number" && Number.isFinite(value.frameHeight) && value.frameHeight > 0 ? value.frameHeight : undefined;
  if (width === undefined || height === undefined) {
    notes.push("Frame bounds are unknown; proposed points cannot be bounds-checked by this adapter.");
  }
  if (Array.isArray(value.notes)) {
    for (const note of value.notes) {
      if (typeof note === "string" && note.length > 0) notes.push(note.slice(0, 500));
    }
  }

  const base: NormalizedEvidence = { images, notes };
  return width !== undefined && height !== undefined ? { ...base, frameBounds: { width, height } } : base;
}

function isSupportedMediaType(value: string): value is GrokImageMediaType {
  return (grokImageMediaTypes as readonly string[]).includes(value);
}

function approximateBase64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
