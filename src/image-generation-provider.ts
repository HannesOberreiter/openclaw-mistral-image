import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

type ImageGenerationProvider = Parameters<OpenClawPluginApi["registerImageGenerationProvider"]>[0];
type ImageGenerationRequest = Parameters<ImageGenerationProvider["generateImage"]>[0];
type ImageGenerationResult = Awaited<ReturnType<ImageGenerationProvider["generateImage"]>>;
type ConfiguredContext = Parameters<NonNullable<ImageGenerationProvider["isConfiguredAsync"]>>[0];

export const PROVIDER_ID = "mistral-image";
export const AUTH_PROVIDER_ID = "mistral";
export const DEFAULT_MODEL = "mistral-medium-latest";

const API_BASE_URL = "https://api.mistral.ai/v1";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

// The image_generation connector does not accept tool_choice "required".
// These instructions make the model call the tool once with the prompt as is.
const INSTRUCTIONS = [
  "You are an image generator.",
  "Call the image generation tool exactly once.",
  "Use the user message verbatim as the prompt argument.",
  "Do not ask questions.",
].join(" ");

/** Result of one HTTP request. Call release after the body is read. */
export type FetchResult = { response: Response; release: () => Promise<void> };

export type FetchFn = (params: {
  url: string;
  init: RequestInit;
  signal: AbortSignal;
  ssrfPolicy: ImageGenerationRequest["ssrfPolicy"];
}) => Promise<FetchResult>;

export type ProviderDeps = {
  resolveApiKey: (cfg: ImageGenerationRequest["cfg"]) => Promise<string | undefined>;
  isConfigured: (ctx: ConfiguredContext) => Promise<boolean>;
  fetch: FetchFn;
};

/** Image reference in a Conversations API response. */
type ImageRef = { kind: "url"; url: string } | { kind: "file"; fileId: string };

export function buildMistralImageGenerationProvider(deps: ProviderDeps): ImageGenerationProvider {
  return {
    id: PROVIDER_ID,
    label: "Mistral Images",
    defaultModel: DEFAULT_MODEL,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    capabilities: {
      generate: {
        maxCount: 1,
        supportsSize: false,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
      edit: { enabled: false },
    },
    isConfiguredAsync: (ctx) => deps.isConfigured(ctx),
    generateImage: (req) => generateImage(deps, req),
  };
}

async function generateImage(
  deps: ProviderDeps,
  req: ImageGenerationRequest,
): Promise<ImageGenerationResult> {
  const apiKey = await deps.resolveApiKey(req.cfg);
  if (!apiKey) {
    throw new Error("Mistral API key missing. Configure the mistral provider first.");
  }
  const model = req.model?.trim() || DEFAULT_MODEL;
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;
  const authHeader = { Authorization: `Bearer ${apiKey}` };

  const conversation = await readJson(
    await deps.fetch({
      url: `${API_BASE_URL}/conversations`,
      init: {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          model,
          inputs: req.prompt,
          instructions: INSTRUCTIONS,
          tools: [{ type: "image_generation" }],
          store: false,
          stream: false,
        }),
      },
      signal,
      ssrfPolicy: req.ssrfPolicy,
    }),
    "Mistral conversation",
  );

  const { ref, revisedPrompt } = findImage(conversation);
  if (!ref) {
    throw new Error(`Mistral did not generate an image. Model reply: ${findText(conversation)}`);
  }

  // A file reference needs the API key. A result URL is a pre-signed URL on
  // another host, so it must not get the API key.
  const download =
    ref.kind === "file"
      ? {
          url: `${API_BASE_URL}/files/${encodeURIComponent(ref.fileId)}/content`,
          headers: { ...authHeader, Accept: "application/octet-stream" },
        }
      : { url: ref.url, headers: {} };
  const buffer = await readBytes(
    await deps.fetch({
      url: download.url,
      init: { method: "GET", headers: download.headers },
      signal,
      ssrfPolicy: req.ssrfPolicy,
    }),
  );

  const mimeType = detectImageMimeType(buffer);
  if (!mimeType) {
    throw new Error("Mistral image download is not a PNG, JPEG, or WebP image");
  }
  return {
    model,
    images: [
      {
        buffer,
        mimeType,
        fileName: `mistral-image.${mimeType.slice("image/".length)}`,
        ...(revisedPrompt ? { revisedPrompt } : {}),
      },
    ],
  };
}

async function readJson(result: FetchResult, label: string): Promise<unknown> {
  try {
    const text = await result.response.text();
    if (!result.response.ok) {
      throw new Error(`${label} failed with HTTP ${result.response.status}: ${text.slice(0, 500)}`);
    }
    return JSON.parse(text) as unknown;
  } finally {
    await result.release();
  }
}

async function readBytes(result: FetchResult): Promise<Buffer> {
  try {
    const { response } = result;
    if (!response.ok) {
      throw new Error(`Mistral image download failed with HTTP ${response.status}`);
    }
    const length = Number(response.headers.get("content-length"));
    if (length > MAX_IMAGE_BYTES) {
      throw new Error(`Mistral image is larger than ${MAX_IMAGE_BYTES} bytes`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
      throw new Error(`Mistral image has an invalid size of ${buffer.length} bytes`);
    }
    return buffer;
  } finally {
    await result.release();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function outputEntries(conversation: unknown): Record<string, unknown>[] {
  if (!isRecord(conversation) || !Array.isArray(conversation.outputs)) {
    return [];
  }
  return conversation.outputs.filter(isRecord);
}

function parseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Finds the first generated image. Current models return a URL in the
 * tool.execution entry. The documented older format returns a tool_file
 * chunk in the message.output entry.
 */
export function findImage(conversation: unknown): { ref?: ImageRef; revisedPrompt?: string } {
  let revisedPrompt: string | undefined;
  let fileRef: ImageRef | undefined;
  for (const entry of outputEntries(conversation)) {
    if (entry.type === "tool.execution" && entry.name === "image_generation") {
      const args = parseJsonRecord(entry.arguments);
      if (typeof args?.prompt === "string") {
        revisedPrompt = args.prompt;
      }
      const info = isRecord(entry.info) ? entry.info : undefined;
      const url = parseJsonRecord(info?.result)?.url;
      if (typeof url === "string" && url.startsWith("https://")) {
        return { ref: { kind: "url", url }, revisedPrompt };
      }
    }
    if (entry.type === "message.output" && Array.isArray(entry.content) && !fileRef) {
      const chunk = entry.content.find(
        (c): c is Record<string, unknown> =>
          isRecord(c) && c.type === "tool_file" && typeof c.file_id === "string",
      );
      if (chunk) {
        fileRef = { kind: "file", fileId: chunk.file_id as string };
      }
    }
  }
  return { ref: fileRef, revisedPrompt };
}

function findText(conversation: unknown): string {
  for (const entry of outputEntries(conversation)) {
    if (entry.type === "message.output" && typeof entry.content === "string") {
      return entry.content.slice(0, 300);
    }
  }
  return "(none)";
}

export function detectImageMimeType(buffer: Buffer): string | undefined {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
