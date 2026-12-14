import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { AiError, ClaudeWritingAssistant } from "../src/ai/writer";
import { silentLogger } from "./helpers";

function assistantWith(create: (...args: any[]) => Promise<any>) {
  const fake = { beta: { messages: { create: vi.fn(create) } } } as unknown as Anthropic;
  return { writer: new ClaudeWritingAssistant("key", silentLogger, fake), create: (fake as any).beta.messages.create };
}

const reply = (text: string, stop_reason = "end_turn") => ({ stop_reason, content: [{ type: "text", text }] });

describe("ClaudeWritingAssistant", () => {
  it("asks Claude Opus 5.5 for structured suggestions, with refusal fallbacks on", async () => {
    const { writer, create } = assistantWith(async () => reply(JSON.stringify({ suggestions: [" Short post "] })));
    expect(await writer.suggest("shorten", "A long post")).toEqual(["Short post"]);

    const params = create.mock.calls[0][0];
    expect(params.model).toBe("claude-opus-5-5");
    expect(params.output_config.format.type).toBe("json_schema");
    expect(params.betas).toContain("server-side-fallback-2026-07-01");
    expect(params.fallbacks).toBe("default");
    expect(params.messages[0].content).toContain("<draft>\nA long post\n</draft>");
  });

  it("reports a refusal instead of reading the content", async () => {
    const { writer } = assistantWith(async () => ({ stop_reason: "refusal", content: [] }));
    await expect(writer.suggest("hooks", "x")).rejects.toMatchObject({ code: "ai_refused" });
  });

  it("reports an answer it can't read", async () => {
    const { writer } = assistantWith(async () => reply("not json"));
    await expect(writer.suggest("polish", "x")).rejects.toMatchObject({ code: "ai_bad_response", status: 502 });
  });

  it("explains a rejected API key", async () => {
    const { writer } = assistantWith(async () => {
      throw new Anthropic.AuthenticationError(401, undefined, "invalid x-api-key", new Headers());
    });
    const err = await writer.suggest("hashtags", "x").catch((e) => e);
    expect(err).toBeInstanceOf(AiError);
    expect(err.code).toBe("ai_key_invalid");
    expect(err.message).toContain("ANTHROPIC_API_KEY");
  });

  it("turns rate limits into a try-again message", async () => {
    const { writer } = assistantWith(async () => {
      throw new Anthropic.RateLimitError(429, undefined, "slow down", new Headers());
    });
    await expect(writer.suggest("hooks", "x")).rejects.toMatchObject({ code: "ai_rate_limited", status: 429 });
  });
});
