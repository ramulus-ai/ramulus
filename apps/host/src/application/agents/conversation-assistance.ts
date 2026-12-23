import {
  type Agent,
  type ConversationAssistanceRequest,
  type ConversationAssistanceResult,
  type ConversationAssistanceSettings,
  type ConversationModel,
  type HostCredential,
  sanitizeNativeTitle,
  suggestionInstructions,
  TITLE_INSTRUCTIONS,
  type Turn,
} from "@ramulus/core";

interface AssistanceStore {
  agent(id: string): Agent | null;
  latestTurn(id: string): Turn | null;
  conversationAssistance(): ConversationAssistanceSettings;
  assistanceRevision(purpose: ConversationAssistanceRequest["purpose"]): number;
  vaultCredential(id: string): HostCredential | null;
  recentConversationMessages(id: string, count: number): { role: string; text: string }[];
}

type Generate = (
  target: ConversationModel,
  instructions: string,
  context: string,
  signal: AbortSignal,
  assertCurrent: () => void,
) => Promise<string>;

function suggestionKey(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[.!?。！？，,、…\s]+$/u, "")
    .trimStart();
}

function parseSuggestions(text: string, count: number, messages: { role: string; text: string }[], previous: string[]) {
  const values: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/giu, ""));
  if (!Array.isArray(values)) throw new Error("Expected suggestions");
  const seen = new Set(previous.map(suggestionKey));
  for (const message of messages) {
    for (const line of message.text.split(/[\n。！？]/u)) {
      const normalized = line.trim().replace(/^(?:[-*]|\d+[.)])\s+/u, "");
      if (message.role === "user") seen.add(suggestionKey(normalized));
      const completed = /^(?:\[x\]|\u2705|已完成|已执行|已解决|completed\b|done\b)\s*[:：]?\s*(.+)/iu.exec(normalized);
      if (completed?.[1]) seen.add(suggestionKey(completed[1]));
    }
  }
  const unique: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const message = value.trim().replace(/\s+/gu, " ");
    if (message.length > 240) continue;
    const key = suggestionKey(message);
    if (!key || seen.has(key) || !/[\p{L}\p{N}]/u.test(key)) continue;
    if (
      /^(?:[请請]?(?:继续|繼續)(?:吧|下一步)?|好的?|可以|确认|確認|下一步|ok(?:ay)?|yes|go on|continue|proceed|next)$/u.test(
        key,
      )
    )
      continue;
    seen.add(key);
    unique.push(message);
    if (unique.length === count) break;
  }
  if (!unique.length) throw new Error("No usable suggestions");
  return unique;
}

export class ConversationAssistance {
  private readonly pending = new Map<string, Promise<ConversationAssistanceResult>>();
  private readonly suggestions = new Map<string, ConversationAssistanceResult>();
  private readonly store: AssistanceStore;
  private readonly generate: Generate;
  constructor(store: AssistanceStore, generate: Generate) {
    this.store = store;
    this.generate = generate;
  }

  titleMode() {
    const settings = this.store.conversationAssistance();
    if (!settings.automaticTitle) return "off";
    return settings.titleModel ? "model" : "native";
  }

  async request(
    agentId: string,
    { turnId, purpose, refresh }: ConversationAssistanceRequest,
  ): Promise<ConversationAssistanceResult> {
    const agent = this.store.agent(agentId);
    const turn = this.store.latestTurn(agentId);
    if (!agent || agent.archived || agent.nativeSubagent || turn?.id !== turnId || turn.status !== "completed") {
      throw new Error("No completed turn");
    }
    const settings = this.store.conversationAssistance();
    const revision = this.store.assistanceRevision(purpose);
    const target = purpose === "title" ? settings.titleModel : settings.suggestionModel;
    if (!target) throw new Error("No model configured");
    const credential = this.store.vaultCredential(target.credentialId);
    if (!credential) throw new Error("Missing credential");
    const key = JSON.stringify([agentId, turnId, purpose, revision, credential.configRevision]);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const cached = this.suggestions.get(key);
    if (cached && !refresh) return cached;
    const messages = this.store.recentConversationMessages(agentId, settings.contextCount);
    if (!messages.length) throw new Error("No messages");
    const count = settings.bubbleCount + 1;
    const instructions =
      purpose === "suggestions"
        ? suggestionInstructions(count)
        : settings.replacePrompt && settings.titlePrompt
          ? settings.titlePrompt
          : [TITLE_INSTRUCTIONS, settings.titlePrompt].filter(Boolean).join("\n");
    const signal = AbortSignal.timeout(15000);
    const context = cached ? { messages, previousSuggestions: cached.suggestions } : messages;
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (
        this.store.latestTurn(agentId)?.id !== turnId ||
        this.store.agent(agentId)?.archived !== false ||
        this.store.vaultCredential(target.credentialId)?.configRevision !== credential.configRevision ||
        this.store.assistanceRevision(purpose) !== revision
      )
        throw new Error("Stale result");
    };
    const task = this.generate(target, instructions, JSON.stringify(context), signal, assertCurrent)
      .then((text) => {
        assertCurrent();
        if (purpose === "title") {
          const title = sanitizeNativeTitle(text);
          if (!title) throw new Error("Invalid title");
          return { title, suggestions: [] };
        }
        const result = { title: null, suggestions: parseSuggestions(text, count, messages, cached?.suggestions ?? []) };
        this.suggestions.delete(key);
        const oldest = this.suggestions.keys().next();
        if (this.suggestions.size >= 64 && !oldest.done) this.suggestions.delete(oldest.value);
        this.suggestions.set(key, result);
        return result;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }
}
