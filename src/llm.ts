import Anthropic from "@anthropic-ai/sdk";

export type Message = Anthropic.MessageParam;
export type Tool = Anthropic.Tool;
export type ToolUse = { id: string; name: string; input: Record<string, unknown> };
export type TurnResult = { toolUses: ToolUse[]; stopReason: string | null };

export interface Llm {
  /** One host turn. Text is handed over as it arrives; tool calls come back at the end. */
  stream(req: {
    system: string; messages: Message[]; tools: Tool[]; signal: AbortSignal; onText: (delta: string) => void;
  }): Promise<TurnResult>;
  /** One plain answer, used off the air. */
  complete(req: { system: string; prompt: string }): Promise<string>;
}

/** Works with Anthropic, or with any provider that serves the same API (set LLM_BASE_URL). */
export class MessagesLlm implements Llm {
  private client: Anthropic;
  private model: string;
  private quick: { thinking?: { type: "disabled" }; output_config?: { effort: "low" } };

  constructor(opts: { apiKey: string; baseUrl: string; model: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey, ...(opts.baseUrl ? { baseURL: opts.baseUrl } : {}) });
    this.model = opts.model;
    // On the phone every second of thinking is dead air. These models allow turning it off;
    // others only allow low effort.
    this.quick = /haiku-5|deepseek/.test(opts.model)
      ? { thinking: { type: "disabled" } }
      : { output_config: { effort: "low" } };
  }

  async stream({ system, messages, tools, signal, onText }: Parameters<Llm["stream"]>[0]): Promise<TurnResult> {
    const stream = this.client.messages.stream(
      {
        model: this.model,
        max_tokens: 2000,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages, tools, ...this.quick,
      },
      { signal, timeout: 15_000, maxRetries: 1 },
    );
    stream.on("text", (delta) => { if (!signal.aborted) onText(delta); });
    const message = await stream.finalMessage();
    const toolUses = message.stop_reason === "tool_use"
      ? message.content.flatMap((b) => (b.type === "tool_use"
        ? [{ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }] : []))
      : [];
    return { toolUses, stopReason: message.stop_reason };
  }

  async complete({ system, prompt }: { system: string; prompt: string }): Promise<string> {
    const message = await this.client.messages.create(
      { model: this.model, max_tokens: 3000, system, messages: [{ role: "user", content: prompt }], ...this.quick },
      { timeout: 30_000 },
    );
    if (message.stop_reason !== "end_turn") throw new Error(`model stopped early: ${message.stop_reason}`);
    return message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  }
}
