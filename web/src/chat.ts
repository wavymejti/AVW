// Client for the backend's POST /api/chat, which streams NDJSON events as the model writes.

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export type ChatEvent =
  | { type: 'mood'; mood: string }
  | { type: 'reaction'; reaction: 'none' | 'surprise' | 'ears_up' | 'ears_back' | 'petted' }
  | { type: 'sentence'; text: string }
  | { type: 'done'; text: string }
  | { type: 'error'; message: string };

const ENDPOINT = 'api/chat';

export class ChatError extends Error {}

/** Sends the conversation and calls onEvent for each streamed event, in order. */
export async function streamChat(
  messages: ChatMessage[],
  onEvent: (ev: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }),
      signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ChatError('The backend is not reachable. Is uvicorn running on port 8000?');
  }
  if (!res.ok || !res.body) {
    let detail = `error ${res.status}`;
    try { detail = (await res.json()).detail ?? detail; } catch { /* not JSON */ }
    throw new ChatError(`Backend: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) onEvent(JSON.parse(line) as ChatEvent);
    }
  }
}
