import { describe, expect, it, vi } from "vitest";
import {
  buildMistralImageGenerationProvider,
  detectImageMimeType,
  type FetchFn,
  type ProviderDeps,
} from "./image-generation-provider.js";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const SIGNED_URL =
  "https://mistralaiblackforestprod.blob.core.windows.net/images/x/image.jpg?sig=a";

type Call = Parameters<FetchFn>[0];

function setup(responses: Response[], options: { apiKey?: string } = { apiKey: "test-key" }) {
  const calls: Call[] = [];
  const fetch: FetchFn = async (params) => {
    calls.push(params);
    const response = responses.shift();
    if (!response) {
      throw new Error(`unexpected request to ${params.url}`);
    }
    return { response, release: async () => {} };
  };
  const deps: ProviderDeps = {
    resolveApiKey: vi.fn(async () => options.apiKey),
    isConfigured: vi.fn(async () => true),
    fetch,
  };
  return { provider: buildMistralImageGenerationProvider(deps), calls };
}

function request(prompt = "A bee on a sunflower") {
  return { provider: "mistral-image", model: "", prompt, cfg: {} };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function urlConversation(url: string) {
  return {
    outputs: [
      {
        type: "tool.execution",
        name: "image_generation",
        arguments: JSON.stringify({ prompt: "A bee on a sunflower, detailed" }),
        info: { result: JSON.stringify({ url }) },
      },
      { type: "message.output", content: `![Image](${url})` },
    ],
  };
}

describe("generateImage", () => {
  it("downloads the image from the result URL without the API key", async () => {
    const { provider, calls } = setup([json(urlConversation(SIGNED_URL)), new Response(JPEG)]);

    const result = await provider.generateImage(request());

    expect(result.model).toBe("mistral-medium-latest");
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.mimeType).toBe("image/jpeg");
    expect(result.images[0]?.fileName).toBe("mistral-image.jpeg");
    expect(result.images[0]?.revisedPrompt).toBe("A bee on a sunflower, detailed");
    expect(result.images[0]?.buffer.equals(JPEG)).toBe(true);

    const conversation = calls[0];
    expect(conversation?.url).toBe("https://api.mistral.ai/v1/conversations");
    expect(conversation?.init.headers).toMatchObject({ Authorization: "Bearer test-key" });
    expect(JSON.parse(String(conversation?.init.body))).toMatchObject({
      model: "mistral-medium-latest",
      inputs: "A bee on a sunflower",
      tools: [{ type: "image_generation" }],
      store: false,
    });
    expect(calls[1]?.url).toBe(SIGNED_URL);
    expect(calls[1]?.init.headers).toEqual({});
  });

  it("downloads a tool_file chunk through the files API with the API key", async () => {
    const conversation = {
      outputs: [
        { type: "tool.execution", name: "image_generation" },
        {
          type: "message.output",
          content: [
            { type: "text", text: "Here is your image" },
            { type: "tool_file", tool: "image_generation", file_id: "file-1", file_type: "png" },
          ],
        },
      ],
    };
    const { provider, calls } = setup([json(conversation), new Response(PNG)]);

    const result = await provider.generateImage({ ...request(), model: "mistral-large-latest" });

    expect(result.model).toBe("mistral-large-latest");
    expect(result.images[0]?.mimeType).toBe("image/png");
    expect(calls[1]?.url).toBe("https://api.mistral.ai/v1/files/file-1/content");
    expect(calls[1]?.init.headers).toMatchObject({ Authorization: "Bearer test-key" });
  });

  it("fails without an API key and sends no request", async () => {
    const { provider, calls } = setup([], {});

    await expect(provider.generateImage(request())).rejects.toThrow("Mistral API key missing");
    expect(calls).toHaveLength(0);
  });

  it("reports the HTTP error of the conversation request", async () => {
    const { provider } = setup([json({ message: "Unauthorized" }, 401)]);

    await expect(provider.generateImage(request())).rejects.toThrow("HTTP 401");
  });

  it("reports the model reply when the model generates no image", async () => {
    const conversation = { outputs: [{ type: "message.output", content: "I cannot do that." }] };
    const { provider } = setup([json(conversation)]);

    await expect(provider.generateImage(request())).rejects.toThrow("I cannot do that.");
  });

  it("rejects a download that is not an image", async () => {
    const { provider } = setup([json(urlConversation(SIGNED_URL)), new Response("<html>")]);

    await expect(provider.generateImage(request())).rejects.toThrow("not a PNG, JPEG, or WebP");
  });
});

describe("detectImageMimeType", () => {
  it("detects WebP", () => {
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);
    expect(detectImageMimeType(webp)).toBe("image/webp");
  });
});
