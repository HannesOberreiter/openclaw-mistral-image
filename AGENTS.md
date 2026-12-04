# AGENTS.md

OpenClaw community plugin. It registers the image-generation provider
`mistral-image`. The provider uses the Mistral Conversations API with the
built-in `image_generation` tool.

## Toolchain

- asdf selects Node from `.tool-versions`. If `node --version` shows another
  major version, put `~/.asdf/shims` first in `PATH`.
- `pnpm check` is the gate before each commit. The scripts are in
  `package.json`.
- `openclaw` is a dev dependency only for types and tests.
  `pnpm-workspace.yaml` blocks its install scripts.

## Plugin SDK

- Import only public SDK subpaths, for example `plugin-sdk/plugin-entry` and
  `plugin-sdk/ssrf-runtime`. Most helpers that bundled plugins use
  (`plugin-sdk/image-generation`, `plugin-sdk/provider-http`,
  `plugin-sdk/provider-auth-runtime`) are private-local. They are not
  available to a community plugin. The catalog is `docs/plugins/sdk-subpaths.md`
  in `openclaw/openclaw`.
- Get the SDK types from `OpenClawPluginApi`, for example
  `Parameters<OpenClawPluginApi["registerImageGenerationProvider"]>[0]`.
- The API key comes from the `mistral` provider through
  `api.runtime.modelAuth`. The plugin has no credential setting of its own.
- The provider has no `models` list. The OpenClaw runtime sends each model
  name to the provider, and Mistral rejects models without connector support.

## Mistral API facts

These facts come from live tests. The Mistral docs do not state all of them.

- Mistral marks the Agents and Conversations API as deprecated. Its successor,
  the Agents SDK, also calls this endpoint for hosted tools.
- A request with `model`, `tools`, and `instructions` works without an agent.
  The plugin sends `store: false`.
- `completion_args.tool_choice` `"required"` fails with built-in connectors.
  The instructions make the model call the tool with the prompt verbatim.
- Current models return the image as a pre-signed blob URL in the
  `tool.execution` entry, in `info.result` (a JSON string). Download the URL
  without the `Authorization` header. The docs also show a `tool_file` chunk
  with a `file_id`. The plugin reads both formats.
- The test images were 1024x768 JPEG files. Size hints have no effect.

## Test a change in OpenClaw

Unit tests mock `fetch`. For each change to the request or download path,
also run the plugin in a real OpenClaw with an isolated `HOME`:

1. Run `pnpm pack --pack-destination /tmp`.
2. Run `openclaw plugins install npm-pack:<tgz> --force --accept-capabilities`.
3. Store a key with `openclaw models auth paste-api-key --provider mistral`.
4. Run `openclaw infer image generate --model mistral-image/mistral-medium-latest --prompt "..." --output /tmp/x.jpg`.
5. Delete the isolated `HOME`. It contains the API key.

Each image generation costs money on the Mistral account.

## Releases

release-please makes releases from Conventional Commits. Use `feat:`, `fix:`,
and `chore:` prefixes. Write the version only through the release PR.
