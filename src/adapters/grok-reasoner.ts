import type { HighLevelReasoner, ReasoningRequest, ReasoningResponse } from "../types.js";
import {
  buildGrokSystemPrompt,
  buildGrokUserPrompt,
  GrokContractError,
  GROK_RESPONSE_SCHEMA,
  parseGrokPlan,
} from "./grok-contract.js";
import { normalizeGrokEvidence, type NormalizedEvidence } from "./grok-evidence.js";

/** The xAI model used when the caller does not name one. Overridable per adapter. */
export const defaultGrokModel = "grok-4.7";
export const defaultGrokBaseUrl = "https://api.x.ai/v1";

export type GrokReasonerErrorCode = "missing_api_key" | "http_error" | "timeout" | "network_error" | "invalid_response";

export class GrokReasonerError extends Error {
  public readonly code: GrokReasonerErrorCode;
  public readonly status: number | undefined;
  public readonly retryable: boolean;

  public constructor(
    code: GrokReasonerErrorCode,
    message: string,
    options: { readonly status?: number; readonly retryable?: boolean; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GrokReasonerError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

export interface GrokReasonerOptions {
  /** Defaults to `process.env.XAI_API_KEY`. The constructor throws when both are absent. */
  readonly apiKey?: string;
  /** xAI model id. Defaults to {@link defaultGrokModel}. */
  readonly model?: string;
  /** OpenAI-compatible API root. Defaults to {@link defaultGrokBaseUrl}. */
  readonly baseUrl?: string;
  /** Per-request timeout. Defaults to 20 s; a timeout is not retried because the frame goes stale. */
  readonly timeoutMs?: number;
  /** Retries for 429, 5xx and network failures. Defaults to 1. */
  readonly maxRetries?: number;
  /** Base backoff between retries. Defaults to 500 ms and doubles per attempt. */
  readonly retryDelayMs?: number;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  /** `json_schema` (default), `json_object`, or `none` when the model rejects structured output. */
  readonly responseFormat?: "json_schema" | "json_object" | "none";
  /** Maximum images attached per request. Defaults to 4. */
  readonly maxImages?: number;
  /** Maximum decoded bytes per image. Defaults to 6 MB; xAI accepts up to 25 MiB. */
  readonly maxImageBytes?: number;
  /** Injectable fetch, for tests, proxies or instrumented transports. */
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Called for every failure, including ones that end in a safe abstention. */
  readonly onError?: (error: GrokReasonerError) => void;
  /** Throw instead of returning a zero-confidence abstention. Defaults to false. */
  readonly throwOnError?: boolean;
}

/**
 * `HighLevelReasoner` backed by xAI's Grok Vision chat completions API.
 *
 * The adapter is deliberately fail-closed: a missing image, a bad JSON body, an
 * HTTP error, a timeout or an action that cannot be grounded in the current
 * observation all end in a zero-confidence response with no action. Such a
 * response raises the controller's screen uncertainty to 1, so `ActionGate`
 * blocks input rather than acting on a guess.
 */
export class GrokHighLevelReasoner implements HighLevelReasoner {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly maxOutputTokens: number;
  private readonly temperature: number;
  private readonly responseFormat: "json_schema" | "json_object" | "none";
  private readonly maxImages: number;
  private readonly maxImageBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly onError: ((error: GrokReasonerError) => void) | undefined;
  private readonly throwOnError: boolean;
  private lastError: GrokReasonerError | undefined;

  public constructor(options: GrokReasonerOptions = {}) {
    const apiKey = options.apiKey ?? readEnv("XAI_API_KEY");
    if (apiKey === undefined || apiKey.length === 0) {
      throw new GrokReasonerError("missing_api_key", "XAI_API_KEY is not set and no apiKey option was provided.");
    }
    const baseUrl = (options.baseUrl ?? defaultGrokBaseUrl).replace(/\/+$/, "");
    if (!/^https?:\/\/[^/]+/.test(baseUrl)) {
      throw new GrokReasonerError("invalid_response", `baseUrl '${baseUrl}' is not an absolute http(s) URL.`);
    }

    this.apiKey = apiKey;
    this.model = options.model ?? defaultGrokModel;
    this.endpoint = `${baseUrl}/chat/completions`;
    this.timeoutMs = positive(options.timeoutMs, 20_000);
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 1));
    this.retryDelayMs = positive(options.retryDelayMs, 500);
    this.maxOutputTokens = positive(options.maxOutputTokens, 2_000);
    this.temperature = options.temperature ?? 0;
    this.responseFormat = options.responseFormat ?? "json_schema";
    this.maxImages = Math.max(1, Math.floor(options.maxImages ?? 4));
    this.maxImageBytes = positive(options.maxImageBytes, 6_000_000);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.onError = options.onError;
    this.throwOnError = options.throwOnError ?? false;
  }

  /** The most recent failure, kept for diagnostics even when abstaining. */
  public getLastError(): GrokReasonerError | undefined {
    return this.lastError;
  }

  public async reason(request: ReasoningRequest): Promise<ReasoningResponse> {
    const evidence = normalizeGrokEvidence(request.evidence, {
      maxImages: this.maxImages,
      maxImageBytes: this.maxImageBytes,
    });

    let raw: string;
    try {
      raw = await this.complete(this.buildRequestBody(request, evidence));
    } catch (error) {
      return this.abstain(request, toGrokError(error));
    }

    try {
      const plan = parseGrokPlan(raw, {
        objects: request.state.objects,
        now: this.now(),
        ...(evidence.frameBounds === undefined ? {} : { frameBounds: evidence.frameBounds }),
      });
      const explanation =
        plan.issues.length === 0 ? plan.explanation : `${plan.explanation} [adapter: ${plan.issues.join(" ")}]`;
      return {
        sceneLabel: plan.sceneLabel,
        proposedRois: plan.proposedRois,
        confidence: plan.confidence,
        needUserConfirmation: plan.needUserConfirmation,
        explanation,
        ...(plan.action === undefined ? {} : { action: plan.action }),
      };
    } catch (error) {
      const wrapped =
        error instanceof GrokContractError
          ? new GrokReasonerError("invalid_response", error.message, { cause: error })
          : toGrokError(error);
      return this.abstain(request, wrapped);
    }
  }

  private buildRequestBody(request: ReasoningRequest, evidence: NormalizedEvidence): Record<string, unknown> {
    const userText = buildGrokUserPrompt(request, evidence);
    const userContent =
      evidence.images.length === 0
        ? userText
        : [
            ...evidence.images.map((image) => ({
              type: "image_url" as const,
              image_url: { url: image.url, detail: image.detail },
            })),
            { type: "text" as const, text: userText },
          ];

    const structured =
      this.responseFormat === "json_schema"
        ? { type: "json_schema", json_schema: { name: "roi_reflex_plan", schema: GROK_RESPONSE_SCHEMA } }
        : this.responseFormat === "json_object"
          ? { type: "json_object" }
          : undefined;

    return {
      model: this.model,
      messages: [
        { role: "system", content: buildGrokSystemPrompt() },
        { role: "user", content: userContent },
      ],
      stream: false,
      temperature: this.temperature,
      max_tokens: this.maxOutputTokens,
      ...(structured === undefined ? {} : { response_format: structured }),
    };
  }

  private async complete(body: Record<string, unknown>): Promise<string> {
    const attempts = this.maxRetries + 1;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.postOnce(body);
      } catch (error) {
        const wrapped = toGrokError(error);
        if (!wrapped.retryable || attempt >= attempts) throw wrapped;
        await delay(this.retryDelayMs * 2 ** (attempt - 1));
      }
    }
  }

  private async postOnce(body: Record<string, unknown>): Promise<string> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await readErrorDetail(response);
        throw new GrokReasonerError(
          "http_error",
          `xAI API returned HTTP ${response.status}${detail.length === 0 ? "" : `: ${detail}`}`,
          { status: response.status, retryable: response.status === 429 || response.status >= 500 },
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        throw new GrokReasonerError("invalid_response", "xAI API response body was not valid JSON.", { cause: error });
      }
      return extractContent(payload);
    } catch (error) {
      if (timedOut) {
        throw new GrokReasonerError("timeout", `xAI API did not respond within ${this.timeoutMs} ms.`, { cause: error });
      }
      throw toGrokError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  private abstain(request: ReasoningRequest, error: GrokReasonerError): ReasoningResponse {
    this.lastError = error;
    this.onError?.(error);
    if (this.throwOnError) throw error;
    return {
      sceneLabel: request.state.label,
      proposedRois: [],
      confidence: 0,
      needUserConfirmation: false,
      explanation: `Grok reasoner produced no usable plan (${error.code}). No action was proposed. ${error.message}`,
    };
  }
}

function extractContent(payload: unknown): string {
  if (!isRecord(payload)) throw new GrokReasonerError("invalid_response", "xAI API response was not a JSON object.");
  const choices = payload["choices"];
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new GrokReasonerError("invalid_response", "xAI API response contained no choices.");
  }
  const first: unknown = choices[0];
  if (!isRecord(first)) throw new GrokReasonerError("invalid_response", "xAI API choice was malformed.");
  const message = first["message"];
  if (!isRecord(message)) throw new GrokReasonerError("invalid_response", "xAI API message was malformed.");
  const refusal = message["refusal"];
  if (typeof refusal === "string" && refusal.length > 0) {
    throw new GrokReasonerError("invalid_response", `Model refused the request: ${refusal.slice(0, 300)}`);
  }
  const content = message["content"];
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new GrokReasonerError("invalid_response", "xAI API message had no text content.");
  }
  return content;
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {
    return "";
  }
}

function toGrokError(error: unknown): GrokReasonerError {
  if (error instanceof GrokReasonerError) return error;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return new GrokReasonerError("timeout", `xAI request was aborted: ${error.message}`, { cause: error });
  }
  return new GrokReasonerError("network_error", error instanceof Error ? error.message : String(error), {
    retryable: true,
    cause: error,
  });
}

function readEnv(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
