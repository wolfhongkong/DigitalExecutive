export function providerConfig(env = process.env) {
  const farm = env.AI_PROVIDER === 'llm-farm';
  const transcriptionMode = env.AI_TRANSCRIPTION_MODE || 'whisper';
  if (!['whisper', 'gemini'].includes(transcriptionMode)) {
    throw new Error('AI_TRANSCRIPTION_MODE must be whisper or gemini.');
  }
  const auth = env.LLM_FARM_AUTH || 'bearer';
  if (farm && !['bearer', 'subscription-key'].includes(auth)) {
    throw new Error('LLM_FARM_AUTH must be bearer or subscription-key.');
  }
  const chatUrl = farm ? env.AI_CHAT_URL : 'https://api.openai.com/v1/chat/completions';
  const transcriptionUrl = farm ? env.AI_TRANSCRIPTION_URL : 'https://api.openai.com/v1/audio/transcriptions';
  const embeddingUrl = farm ? env.AI_EMBEDDING_URL : 'https://api.openai.com/v1/embeddings';
  for (const value of [chatUrl, transcriptionUrl, embeddingUrl].filter(Boolean)) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('AI endpoint URLs must use HTTPS and must not contain credentials.');
    if (farm && url.origin !== 'https://aoai-farm.bosch-temp.com') {
      throw new Error('LLM Farm endpoints must use https://aoai-farm.bosch-temp.com.');
    }
  }
  return {
    name: farm ? 'LLM Farm' : 'OpenAI',
    apiKey: farm ? env.MODEL_FARM_API_KEY || env.BMF_API_KEY || env.LLM_FARM_API_KEY : env.OPENAI_API_KEY,
    model: farm ? env.AI_MODEL : env.OPENAI_MODEL || 'gpt-4.1-mini',
    transcriptionModel: env.AI_TRANSCRIPTION_MODEL || 'whisper-1',
    transcriptionMode,
    chatUrl, transcriptionUrl, embeddingUrl,
    // Farm deployments are addressed by URL; the deployment name doubles as the model label.
    embeddingModel: !embeddingUrl ? null : env.AI_EMBEDDING_MODEL || (farm
      ? embeddingUrl.match(/\/deployments\/([^/]+)\//)?.[1] || 'farm-embedding'
      : 'text-embedding-3-small'),
    header: farm && auth === 'subscription-key' ? 'genaiplatform-farm-subscription-key' : 'Authorization',
    configurationError: farm && (!chatUrl || !env.AI_MODEL)
      ? 'LLM Farm requires AI_CHAT_URL and AI_MODEL from your gateway documentation. The subscription key is stored, but no verified chat route/deployment has been supplied.'
      : null,
  };
}

export function providerHeaders(apiKey, provider) {
  return provider?.header === 'genaiplatform-farm-subscription-key'
    ? { 'genaiplatform-farm-subscription-key': apiKey }
    : { Authorization: `Bearer ${apiKey}` };
}

const OPENAI_CHAT_URL = 'https://api.openai.com/v1/chat/completions';

// POSTs JSON (or FormData) to an AI endpoint, defaulting to the chat URL. With httpError, a non-OK status
// throws httpError(status), which may return an Error or a message; without it the caller checks the response.
export async function providerPost({ url, apiKey, provider, fetcher = fetch, timeout = 60_000, signal, body, httpError }) {
  const signals = [signal, timeout && AbortSignal.timeout(timeout)].filter(Boolean);
  const form = body instanceof FormData;
  const response = await fetcher(url || provider?.chatUrl || OPENAI_CHAT_URL, {
    method: 'POST', redirect: 'error', signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    headers: { ...providerHeaders(apiKey, provider), ...(form ? {} : { 'Content-Type': 'application/json' }) },
    body: form ? body : JSON.stringify(body),
  });
  if (!response.ok && httpError) {
    const error = httpError(response.status);
    throw error instanceof Error ? error : new Error(error);
  }
  return response;
}

// Sends a chat completion request and returns the first choice.
export async function chatCompletion(options) {
  return (await (await providerPost(options)).json()).choices?.[0];
}

// Parses a JSON reply, tolerating a Markdown code fence; returns null when it is not valid JSON.
export function parseJsonReply(raw) {
  try { return JSON.parse(String(raw).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch { return null; }
}

// Strictly reads the JSON object of a completed choice; label names the feature in error messages.
export function jsonReply(choice, label, consequence = '') {
  if (choice?.finish_reason && choice.finish_reason !== 'stop') throw new Error(`${label} response was incomplete.`);
  const raw = choice?.message?.content;
  if (typeof raw !== 'string') throw new Error(`${label} AI provider returned no content.`);
  const parsed = parseJsonReply(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error(`${label} AI provider returned invalid JSON.${consequence ? ` ${consequence}` : ''}`);
  return parsed;
}
