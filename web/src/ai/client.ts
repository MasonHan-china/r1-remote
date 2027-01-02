import { redactSecret, validateAiBaseUrl, type AiByokConfig } from './config';
import { convertAudioBlobToWav } from './micRecorder';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiClientOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function createCombinedSignal(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const ctrl = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => ctrl.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      ctrl.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new DOMException('Request timeout', 'TimeoutError'));
  }, timeoutMs);

  return {
    signal: ctrl.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

async function readSafeErrorDetail(resp: Response, apiKey: string): Promise<string> {
  let detail = '';
  try {
    const text = await resp.text();
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown };
      const errMsg = parsed?.error?.message;
      const topMsg = parsed?.message;
      detail =
        typeof errMsg === 'string'
          ? errMsg
          : typeof topMsg === 'string'
            ? topMsg
            : text;
    } catch {
      detail = text;
    }
  } catch {
    detail = resp.statusText;
  }
  const clean = redactSecret(detail.replace(/\s+/g, ' ').trim(), apiKey).slice(0, 140);
  if (resp.status === 401 || resp.status === 403) {
    return `API Key 认证或权限/额度受限（HTTP ${resp.status}）${clean ? `：${clean}` : '，请检查密钥与模型权限'}`;
  }
  if (resp.status === 429) {
    return `接口请求频率或额度受限（HTTP 429）${clean ? `：${clean}` : ''}`;
  }
  return `AI 接口错误（HTTP ${resp.status}）${clean ? `：${clean}` : ''}`;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function extractPayloadError(
  parsed: { error?: unknown } | null | undefined,
  apiKey: string
): string | null {
  const errObj = parsed?.error;
  if (!errObj) return null;
  let raw = '';
  if (typeof errObj === 'string') {
    raw = errObj;
  } else if (typeof errObj === 'object') {
    const rec = errObj as { message?: unknown; code?: unknown };
    raw =
      typeof rec.message === 'string'
        ? rec.message
        : typeof rec.code === 'string'
          ? rec.code
          : JSON.stringify(errObj);
  } else {
    raw = String(errObj);
  }
  return redactSecret(raw.replace(/\s+/g, ' ').trim(), apiKey).slice(0, 140) || '未知接口错误';
}

function parseSseDataPayload(payload: string, apiKey: string): string {
  let parsed: {
    error?: unknown;
    choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>;
  };
  try {
    parsed = JSON.parse(payload);
  } catch {
    // Skip malformed SSE JSON line
    return '';
  }
  const streamErr = extractPayloadError(parsed, apiKey);
  if (streamErr) {
    throw new Error(`AI 接口返回错误：${streamErr}`);
  }
  return (
    extractMessageContent(parsed?.choices?.[0]?.delta?.content) ||
    extractMessageContent(parsed?.choices?.[0]?.message?.content)
  );
}

function extractMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          return (item as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

function buildProviderChatExtras(config: AiByokConfig): Record<string, unknown> {
  // Explicitly disable chain-of-thought thinking on presets whose default models
  // (e.g. DashScope qwen3.8-flash, DeepSeek deepseek-flash) enable thinking by default,
  // preventing reasoning_content from exhausting max_tokens or delaying first-sentence TTS.
  // Skip non-hybrid/legacy models or custom proxies to avoid upstream HTTP 400.
  const model = config.model.trim().toLowerCase();
  if (config.provider === 'dashscope') {
    if (
      model.startsWith('qwen2') ||
      model.startsWith('qwq') ||
      model.includes('thinking') ||
      model === 'qwen-long'
    ) {
      return {};
    }
    return { enable_thinking: false };
  }
  if (config.provider === 'deepseek') {
    if (model.includes('reasoner')) {
      return {};
    }
    return { thinking: { type: 'disabled' } };
  }
  return {};
}

export async function transcribeAudio(
  audioBlob: Blob,
  config: AiByokConfig,
  opts: AiClientOptions & { skipWavConvert?: boolean } = {}
): Promise<string> {
  const urlCheck = validateAiBaseUrl(config.baseUrl);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.error);
  }
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new Error('请先在 AI 设置中填写 API Key');
  }
  const asrModel = config.asrModel.trim();
  if (config.asrMode === 'none' || !asrModel) {
    throw new Error('当前服务商未配置语音识别模型，请使用底部输入框或切换百炼/硅基流动/智谱');
  }

  const fetchFn = opts.fetchImpl ?? fetch;
  const prepared = opts.skipWavConvert
    ? { blob: audioBlob, filename: 'speech.wav', format: 'wav' }
    : await convertAudioBlobToWav(audioBlob);

  const { signal, cleanup, didTimeout } = createCombinedSignal(opts.signal, opts.timeoutMs ?? 20_000);
  try {
    if (config.asrMode === 'chat_audio') {
      const b64 = await blobToBase64(prepared.blob);
      const mime = prepared.blob.type || `audio/${prepared.format}`;
      const resp = await fetchFn(`${urlCheck.url}/chat/completions`, {
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: asrModel,
          stream: false,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_audio',
                  input_audio: {
                    data: `data:${mime};base64,${b64}`,
                    format: prepared.format,
                  },
                },
              ],
            },
          ],
        }),
        signal,
      });

      if (!resp.ok) {
        throw new Error(await readSafeErrorDetail(resp, apiKey));
      }
      const data = (await resp.json()) as {
        error?: unknown;
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const payloadErr = extractPayloadError(data, apiKey);
      if (payloadErr) {
        throw new Error(`语音识别接口错误：${payloadErr}`);
      }
      const text = extractMessageContent(data?.choices?.[0]?.message?.content).trim();
      if (!text) {
        throw new Error('没听清你说的话，请靠近一点再试一次');
      }
      return text;
    }

    // Standard OpenAI-compatible multipart /audio/transcriptions (SiliconFlow / Zhipu / Custom)
    // Omit hardcoded language so bilingual Chinese/English personas (e.g. 英语小伙伴) auto-detect cleanly
    const form = new FormData();
    form.append('file', prepared.blob, prepared.filename);
    form.append('model', asrModel);

    const resp = await fetchFn(`${urlCheck.url}/audio/transcriptions`, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: form,
      signal,
    });

    if (!resp.ok) {
      throw new Error(await readSafeErrorDetail(resp, apiKey));
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    let text = '';
    if (contentType.includes('application/json')) {
      const data = (await resp.json()) as { error?: unknown; text?: unknown };
      const payloadErr = extractPayloadError(data, apiKey);
      if (payloadErr) {
        throw new Error(`语音识别接口错误：${payloadErr}`);
      }
      text = typeof data?.text === 'string' ? data.text.trim() : '';
    } else if (!contentType || contentType.includes('text/plain')) {
      text = (await resp.text()).trim();
    } else {
      throw new Error(`语音识别接口返回了非预期类型（${contentType.split(';')[0]}），请检查接口地址`);
    }
    if (!text) {
      throw new Error('没听清你说的话，请靠近一点再试一次');
    }
    return text;
  } catch (err) {
    if (opts.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (didTimeout()) {
      throw new Error('语音识别超时，请检查网络连接后重试');
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecret(msg, apiKey));
  } finally {
    cleanup();
  }
}

export async function streamChatCompletion(
  messages: readonly ChatMessage[],
  config: AiByokConfig,
  opts: AiClientOptions & {
    onDelta: (delta: string) => void;
    maxTokens?: number;
  }
): Promise<string> {
  const urlCheck = validateAiBaseUrl(config.baseUrl);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.error);
  }
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new Error('请先在 AI 设置中填写 API Key');
  }
  const model = config.model.trim();
  if (!model) {
    throw new Error('请先在 AI 设置中填写对话模型名称');
  }

  const fetchFn = opts.fetchImpl ?? fetch;
  const { signal, cleanup, didTimeout } = createCombinedSignal(opts.signal, opts.timeoutMs ?? 35_000);

  try {
    const resp = await fetchFn(`${urlCheck.url}/chat/completions`, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        temperature: 0.7,
        max_tokens: opts.maxTokens ?? 420,
        ...buildProviderChatExtras(config),
      }),
      signal,
    });

    if (!resp.ok) {
      throw new Error(await readSafeErrorDetail(resp, apiKey));
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    // Fallback if upstream returns non-streaming JSON
    if (contentType.includes('application/json') || !resp.body) {
      const json = (await resp.json()) as {
        error?: unknown;
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const payloadErr = extractPayloadError(json, apiKey);
      if (payloadErr) {
        throw new Error(`AI 接口返回错误：${payloadErr}`);
      }
      const full = extractMessageContent(json?.choices?.[0]?.message?.content);
      if (full) opts.onDelta(full);
      return full;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let sseBuffer = '';
    let fullText = '';
    let sawDone = false;

    try {
      while (!sawDone) {
        if (opts.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });

        const lines = sseBuffer.split(/\r?\n/);
        sseBuffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            sawDone = true;
            break;
          }
          const piece = parseSseDataPayload(payload, apiKey);
          if (piece) {
            fullText += piece;
            opts.onDelta(piece);
          }
        }
      }

      // Flush final decoder/buffer tail if stream closed without [DONE]
      if (!sawDone) {
        const tail = (sseBuffer + decoder.decode()).trim();
        if (tail.startsWith('data:')) {
          const payload = tail.slice(5).trim();
          if (payload && payload !== '[DONE]') {
            const piece = parseSseDataPayload(payload, apiKey);
            if (piece) {
              fullText += piece;
              opts.onDelta(piece);
            }
          }
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }

    return fullText;
  } catch (err) {
    if (opts.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (didTimeout()) {
      throw new Error('AI 回复超时，请检查网络连接后重试');
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecret(msg, apiKey));
  } finally {
    cleanup();
  }
}

export async function testAiConnection(
  config: AiByokConfig,
  opts: AiClientOptions = {}
): Promise<{ ok: true; latencyMs: number; replyPreview: string }> {
  const urlCheck = validateAiBaseUrl(config.baseUrl);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.error);
  }
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new Error('请先填写 API Key');
  }
  const model = config.model.trim();
  if (!model) {
    throw new Error('请先填写对话模型名称');
  }

  const fetchFn = opts.fetchImpl ?? fetch;
  const started = Date.now();
  const { signal, cleanup, didTimeout } = createCombinedSignal(opts.signal, opts.timeoutMs ?? 12_000);
  try {
    const resp = await fetchFn(`${urlCheck.url}/chat/completions`, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        stream: false,
        max_tokens: 16,
        messages: [{ role: 'user', content: '请只回复：连接成功' }],
        ...buildProviderChatExtras(config),
      }),
      signal,
    });

    if (!resp.ok) {
      throw new Error(await readSafeErrorDetail(resp, apiKey));
    }

    const data = (await resp.json()) as {
      error?: unknown;
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const payloadErr = extractPayloadError(data, apiKey);
    if (payloadErr) {
      throw new Error(`AI 接口返回错误：${payloadErr}`);
    }
    const preview = redactSecret(
      extractMessageContent(data?.choices?.[0]?.message?.content).trim(),
      apiKey
    ).slice(0, 24);
    return {
      ok: true,
      latencyMs: Math.max(1, Date.now() - started),
      replyPreview: preview || 'OK',
    };
  } catch (err) {
    if (opts.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (didTimeout()) {
      throw new Error('测试连通超时，请检查接口地址或网络');
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecret(msg, apiKey));
  } finally {
    cleanup();
  }
}
