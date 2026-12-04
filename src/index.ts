import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  AUTH_PROVIDER_ID,
  buildMistralImageGenerationProvider,
} from "./image-generation-provider.js";

export default definePluginEntry({
  id: "mistral-image",
  name: "Mistral Image Generation",
  description: "Image generation with the Mistral image_generation tool",
  register(api) {
    api.registerImageGenerationProvider(
      buildMistralImageGenerationProvider({
        // Use the API key of the official mistral provider.
        resolveApiKey: async (cfg) =>
          (
            await api.runtime.modelAuth.resolveApiKeyForProvider({
              provider: AUTH_PROVIDER_ID,
              cfg,
            })
          ).apiKey,
        isConfigured: (ctx) =>
          api.runtime.modelAuth.isProviderApiKeyConfiguredAsync({
            provider: AUTH_PROVIDER_ID,
            ...ctx,
          }),
        fetch: ({ url, init, signal, ssrfPolicy }) =>
          fetchWithSsrFGuard({ url, init, signal, policy: ssrfPolicy, requireHttps: true }),
      }),
    );
  },
});
