import type { Recipe } from "../driver";
import { npmTool } from "../install";

const VERSION = "1.19.5";

/** OpenCode on the Anthropic route, with the opencode.json the banner prints. */
export const opencode: Recipe = {
  name: "opencode/anthropic",
  choice: { agent: "opencode", provider: "anthropic" },
  install: () => npmTool("opencode", "opencode-ai", VERSION),
  env: ({ key }) => ({ ANTHROPIC_API_KEY: key }),
  promptArgs: (prompt) => ["run", prompt],
  modelPath: /^\/v1\/messages$/,
};

/** OpenCode on the OpenAI API key route (Responses API). */
export const opencodeOpenAI: Recipe = {
  ...opencode,
  name: "opencode/openai",
  choice: { agent: "opencode", provider: "openai" },
  env: ({ key }) => ({ OPENAI_API_KEY: key }),
  modelPath: /^\/v1\/(responses|chat\/completions)$/,
};

/** OpenCode on the Google Gemini API key route. */
export const opencodeGoogle: Recipe = {
  ...opencode,
  name: "opencode/google",
  choice: { agent: "opencode", provider: "google" },
  env: ({ key }) => ({ GOOGLE_GENERATIVE_AI_API_KEY: key }),
  modelPath:
    /^\/v1beta\/(models\/[^/?]+:(stream)?generateContent|interactions)$/i,
};
