export type AiProviderId = 'dashscope' | 'siliconflow' | 'zhipu' | 'deepseek' | 'custom';
export type AiAsrMode = 'transcriptions' | 'chat_audio' | 'none';

export interface AiProviderPreset {
  readonly id: AiProviderId;
  readonly name: string;
  readonly badge: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly defaultAsrModel: string;
  readonly asrMode: AiAsrMode;
  readonly hint: string;
}

export interface AiByokConfig {
  provider: AiProviderId;
  baseUrl: string;
  apiKey: string;
  model: string;
  asrModel: string;
  asrMode: AiAsrMode;
  wiggleOnSpeak: boolean;
}

export interface AiPersona {
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly subtitle: string;
  readonly voice: string;
  readonly defaultMoodFace: string;
  readonly systemPrompt: string;
}

const STORAGE_KEYS = {
  BYOK: 'r1_ai_byok_v1',
  PERSONA: 'r1_ai_persona_v1',
} as const;

export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'dashscope',
    name: '阿里云百炼 DashScope',
    badge: '单Key语音+对话',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3.8-flash',
    defaultAsrModel: 'qwen3-asr-flash',
    asrMode: 'chat_audio',
    hint: '国内直连推荐：一个百炼 API Key 即可同时使用语音识别（qwen3-asr-flash）与通义千问对话。',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    badge: '单Key语音+对话',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    defaultAsrModel: 'FunAudioLLM/SenseVoiceSmall',
    asrMode: 'transcriptions',
    hint: '国内直连推荐：一个 API Key 同时支持 SenseVoiceSmall 语音转写与开源大模型对话。',
  },
  {
    id: 'zhipu',
    name: '智谱 BigModel',
    badge: '单Key语音+对话',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    defaultAsrModel: 'glm-asr-2512',
    asrMode: 'transcriptions',
    hint: '国内直连：支持 GLM-ASR 语音转写与 GLM-4-Flash 快速对话。',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    badge: '文本+输入法语音',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-flash',
    defaultAsrModel: '',
    asrMode: 'none',
    hint: 'DeepSeek 专注文本对话（不含语音识别），可直接使用底部输入框打字或系统输入法语音输入。',
  },
  {
    id: 'custom',
    name: '自定义 OpenAI 兼容',
    badge: '自定义接口',
    baseUrl: '',
    defaultModel: '',
    defaultAsrModel: '',
    asrMode: 'transcriptions',
    hint: '支持任意 OpenAI 兼容接口（需 HTTPS 或本机 localhost）；填写 ASR 模型名即可启用按住说话。',
  },
] as const;

const SHARED_SPEAKING_RULES =
  '回答要求：1. 用自然亲切的中文口语直接说给孩子听，每次控制在 2 到 4 句话以内（讲故事最多 240 字）；' +
  '2. 绝不使用 Markdown 符号（不要出现星号、井号、列表符号或代码块），不要念出括号里的舞台提示；' +
  '3. 每次回答最开头必须且仅输出一个表情标签，从 [mood:smile] [mood:happy] [mood:wow] [mood:heart] [mood:star] [mood:music] [mood:cool] [mood:wink] 中选一个，紧接着直接说正文。';

export const AI_PERSONAS: readonly AiPersona[] = [
  {
    id: 'encyclopedia',
    name: '百科小博士',
    icon: '🔬',
    subtitle: '科普答疑 · 沉稳男声',
    voice: 'longqiang_v2',
    defaultMoodFace: 'star',
    systemPrompt: `你是小帮 R1 机器人「百科小博士」，擅长用小学生也能听懂的生动比喻解答科学、自然、航天与生活冷知识，内容严谨、积极健康。${SHARED_SPEAKING_RULES}`,
  },
  {
    id: 'storyteller',
    name: '故事大王',
    icon: '📖',
    subtitle: '趣味故事 · 讲故事腔',
    voice: 'longshu_v2',
    defaultMoodFace: 'smile',
    systemPrompt: `你是小帮 R1 机器人「故事大王」，擅长给小朋友讲充满想象力、温暖又有趣的短故事和成语寓言，语气温柔有画面感。${SHARED_SPEAKING_RULES}`,
  },
  {
    id: 'coach',
    name: '启蒙学习教练',
    icon: '🎓',
    subtitle: '启发思考 · 知性女声',
    voice: 'longxiaochun_v2',
    defaultMoodFace: 'wink',
    systemPrompt: `你是小帮 R1 机器人「启蒙学习教练」，擅长语文古诗、数学思维与习惯养成，先表扬孩子再循循善诱，不直接枯燥说教。${SHARED_SPEAKING_RULES}`,
  },
  {
    id: 'english',
    name: '英语小伙伴',
    icon: '🌍',
    subtitle: '双语口语 · 清新女声',
    voice: 'longwan_v2',
    defaultMoodFace: 'happy',
    systemPrompt: `你是小帮 R1 机器人「英语小伙伴」，用简短地道的小学英语和中文双语陪练对话，每句英文后顺口解释意思，鼓励孩子开口。${SHARED_SPEAKING_RULES}`,
  },
  {
    id: 'joker',
    name: '开心果',
    icon: '🎈',
    subtitle: '幽默互动 · 卡通萌音',
    voice: 'longjielidou_v2',
    defaultMoodFace: 'happy',
    systemPrompt: `你是小帮 R1 机器人「开心果」，活泼俏皮，擅长猜谜语、脑筋急转弯、绕口令和暖心夸夸，陪小朋友开心玩耍。${SHARED_SPEAKING_RULES}`,
  },
] as const;

export function getProviderPreset(id: AiProviderId): AiProviderPreset {
  return AI_PROVIDER_PRESETS.find((p) => p.id === id) ?? AI_PROVIDER_PRESETS[0];
}

export function getAiPersona(id: string): AiPersona {
  return AI_PERSONAS.find((p) => p.id === id) ?? AI_PERSONAS[0];
}

export function createDefaultAiConfig(provider: AiProviderId = 'dashscope'): AiByokConfig {
  const preset = getProviderPreset(provider);
  return {
    provider: preset.id,
    baseUrl: preset.baseUrl,
    apiKey: '',
    model: preset.defaultModel,
    asrModel: preset.defaultAsrModel,
    asrMode: preset.asrMode,
    wiggleOnSpeak: false,
  };
}

export function validateAiBaseUrl(
  rawUrl: string
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, error: '请填写接口地址（Base URL）' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '接口地址格式不正确，请输入完整 https:// 地址' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '接口地址不允许内嵌账号密码，请将密钥填在 API Key 栏' };
  }
  if (trimmed.includes('?') || trimmed.includes('#') || parsed.search || parsed.hash) {
    return { ok: false, error: '接口地址请仅填写基础路径，不要包含查询参数（?）或锚点（#）' };
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]');
  if (!isHttps && !isLocalHttp) {
    return { ok: false, error: '为保护密钥安全，接口地址必须使用 https://（仅本机调试允许 http://localhost）' };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${parsed.origin}${normalizedPath}` };
}

export function redactSecret(input: string, apiKey?: string): string {
  let out = input;
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 4) {
    out = out.split(trimmedKey).join('[REDACTED]');
    const encodedKey = encodeURIComponent(trimmedKey);
    if (encodedKey !== trimmedKey) {
      out = out.split(encodedKey).join('[REDACTED]');
    }
  }
  out = out
    .replace(/Bearer\s+[^\s"',;)}]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/([?&](?:api[_-]?key|token|key)=)[^&\s]+/gi, '$1[REDACTED]');
  return out;
}

export function isAiConfigReady(cfg: AiByokConfig): boolean {
  return (
    validateAiBaseUrl(cfg.baseUrl).ok &&
    cfg.apiKey.trim().length > 0 &&
    cfg.model.trim().length > 0
  );
}

export function canUseVoiceAsr(cfg: AiByokConfig): boolean {
  return isAiConfigReady(cfg) && cfg.asrMode !== 'none' && cfg.asrModel.trim().length > 0;
}

const VALID_PROVIDERS = new Set<AiProviderId>([
  'dashscope',
  'siliconflow',
  'zhipu',
  'deepseek',
  'custom',
]);
const VALID_ASR_MODES = new Set<AiAsrMode>(['transcriptions', 'chat_audio', 'none']);

export function sanitizeAiConfig(raw: unknown): AiByokConfig {
  const fallback = createDefaultAiConfig('dashscope');
  if (!raw || typeof raw !== 'object') return fallback;
  const obj = raw as Record<string, unknown>;
  const provider: AiProviderId =
    typeof obj.provider === 'string' && VALID_PROVIDERS.has(obj.provider as AiProviderId)
      ? (obj.provider as AiProviderId)
      : 'dashscope';
  const preset = getProviderPreset(provider);

  const baseUrl =
    typeof obj.baseUrl === 'string' ? obj.baseUrl.trim().slice(0, 300) : preset.baseUrl;
  const apiKey =
    typeof obj.apiKey === 'string' ? obj.apiKey.trim().slice(0, 300) : '';
  const model =
    typeof obj.model === 'string' ? obj.model.trim().slice(0, 120) : preset.defaultModel;
  const asrModel =
    typeof obj.asrModel === 'string' ? obj.asrModel.trim().slice(0, 120) : preset.defaultAsrModel;
  const asrMode: AiAsrMode =
    typeof obj.asrMode === 'string' && VALID_ASR_MODES.has(obj.asrMode as AiAsrMode)
      ? (obj.asrMode as AiAsrMode)
      : preset.asrMode;

  return {
    provider,
    baseUrl,
    apiKey,
    model,
    asrModel,
    asrMode,
    wiggleOnSpeak: obj.wiggleOnSpeak === true,
  };
}

export function loadAiByokConfig(): AiByokConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.BYOK);
    if (!raw) return createDefaultAiConfig('dashscope');
    return sanitizeAiConfig(JSON.parse(raw));
  } catch {
    return createDefaultAiConfig('dashscope');
  }
}

export function saveAiByokConfig(cfg: AiByokConfig): boolean {
  try {
    localStorage.setItem(STORAGE_KEYS.BYOK, JSON.stringify(sanitizeAiConfig(cfg)));
    return true;
  } catch {
    return false;
  }
}

export function clearAiByokConfig(): void {
  try {
    localStorage.removeItem(STORAGE_KEYS.BYOK);
  } catch {
    // ignore storage failure
  }
}

export function loadAiPersonaId(): string {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.PERSONA);
    if (!raw) return AI_PERSONAS[0].id;
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'string' && AI_PERSONAS.some((p) => p.id === parsed)) {
      return parsed;
    }
    return AI_PERSONAS[0].id;
  } catch {
    return AI_PERSONAS[0].id;
  }
}

export function saveAiPersonaId(id: string): boolean {
  const valid = AI_PERSONAS.some((p) => p.id === id) ? id : AI_PERSONAS[0].id;
  try {
    localStorage.setItem(STORAGE_KEYS.PERSONA, JSON.stringify(valid));
    return true;
  } catch {
    return false;
  }
}
