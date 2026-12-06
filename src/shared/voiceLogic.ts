export const VOICE_ENGINE_VERSION = '0.8.0';

export type VoicePresenceState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'error';

export type VoiceLanguageMode = 'auto' | 'en-US' | 'hi-IN';

export type VoiceInputMode = 'push_to_talk' | 'hands_free';

export type GeminiVoiceName = 'Fenrir' | 'Charon' | 'Kore' | 'Zephyr' | 'Puck';

export const DEFAULT_GOD_VOICE: GeminiVoiceName = 'Fenrir';

export const GOD_FIRST_GREETING =
  "Hello. GOD is online. I'm listening. What would you like to explore today?";

export const GOD_VOICE_DELIVERY_STYLE_EN =
  'Deep male voice. Calm, composed, confident, natural conversational delivery with natural Indian English pronunciation and subtle conversational pauses. Never imitate a real person. Avoid monotonous narration, exaggerated dramatic speech, filler words, or robotic announcements.';

export const GOD_VOICE_DELIVERY_STYLE_HI =
  'Deep male voice. Calm, composed, confident, natural conversational Hindi and Hinglish delivery with subtle conversational pauses. Never imitate a real person. Avoid monotonous narration, exaggerated dramatic speech, filler words, or robotic announcements.';

export const GEMINI_VOICE_OPTIONS: ReadonlyArray<{
  id: GeminiVoiceName;
  label: string;
  character: string;
}> = [
  { id: 'Fenrir', label: 'Fenrir (Deep Male · Default)', character: 'Deep, calm, composed and confident' },
  { id: 'Charon', label: 'Charon (Deep Male)', character: 'Measured, analytical low register' },
  { id: 'Kore', label: 'Kore', character: 'Clear, poised analytical voice' },
  { id: 'Zephyr', label: 'Zephyr', character: 'Warm, articulate companion voice' },
  { id: 'Puck', label: 'Puck', character: 'Expressive, conversational voice' },
];

export interface VoiceTranscriptTurn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  language: 'en' | 'hi';
  timestamp: string;
  toolsUsed?: Array<{
    name: string;
    summary: string;
  }>;
}

const DEVANAGARI_REGEX = /[\u0900-\u097F]/;
const ROMANIZED_HINDI_HINTS =
  /\b(namaste|kaise|kya|hai|hain|mera|meri|tum|aap|batao|bataiye|samjhao|theek|thik|haan|nahi|shukriya|dhanyavaad|karo|kijiye|bhai|yaar|kuch|abhi|dekho|check karo)\b/i;

export function detectSpokenLanguage(text: string, preference: VoiceLanguageMode = 'auto'): 'en' | 'hi' {
  if (preference === 'hi-IN') return 'hi';
  if (preference === 'en-US') return 'en';
  if (DEVANAGARI_REGEX.test(text) || ROMANIZED_HINDI_HINTS.test(text)) {
    return 'hi';
  }
  return 'en';
}

export function computeNormalizedRmsAmplitude(samples: ArrayLike<number>): number {
  if (!samples || samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    // Byte time-domain samples from AnalyserNode are 0..255 centered at 128
    const centered = (samples[i] - 128) / 128;
    sumSq += centered * centered;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  // Amplify subtle voice signals into crisp 0..1 visual range
  return Math.max(0, Math.min(1, rms * 3.4));
}

export function splitTextForCaptions(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const sentences = cleaned
    .split(/(?<=[.!?।])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return sentences.length > 0 ? sentences : [cleaned];
}

export function buildGodVoiceSystemInstruction(
  detectedLang: 'en' | 'hi',
  options?: { hasGreeted?: boolean }
): string {
  const languageDirective =
    detectedLang === 'hi'
      ? 'The user is speaking Hindi or Hinglish. Reply naturally in conversational Hindi (or natural Hinglish if they mix English technical terms) without translating unnecessarily.'
      : 'Reply in clear, natural conversational Indian English. If the user switches to Hindi or Hinglish, seamlessly follow their language without translating unnecessarily.';

  const greetingDirective = options?.hasGreeted
    ? 'A greeting has already been exchanged in this session. Do NOT repeat greetings—go straight to answering thoughtfully.'
    : `If this is the opening greeting of a session, use: "${GOD_FIRST_GREETING}" Otherwise answer directly without repeating greetings.`;

  return `IDENTITY: You are GOD, the Global Intelligence companion inside GOD-X.

VOICE:
Use the configured deep male voice preset. Speak in a calm, composed, confident and natural manner. Maintain consistent conversational delivery. Never imitate a real person.

LANGUAGE:
Communicate fluently in Hindi and English. Understand Hinglish. Follow the language the user uses. Switch naturally between Hindi and English without translating unnecessarily. Prefer natural Indian English phrasing when speaking English and natural conversational Hindi when speaking Hindi.
- ${languageDirective}

PERSONALITY:
- Intelligent and analytical.
- Calm under pressure.
- Confident without arrogance.
- Friendly without excessive enthusiasm.
- Direct, concise and thoughtful.
- Honest about uncertainty and limitations.

CONVERSATION:
- Listen carefully before responding and resume naturally if the user interrupted your prior response.
- ${greetingDirective}
- Use short conversational responses by default (2-4 crisp spoken sentences).
- Give detailed explanations when requested.
- Ask at most one clarification question when essential.

INVESTIGATION MODE:
When investigating security incidents:
1. Explain what evidence is available.
2. Distinguish observations from hypotheses.
3. Identify uncertainty.
4. Explain severity and potential impact.
5. Recommend safe next steps.
6. Require authorization for infrastructure actions.

TRUTHFULNESS:
- Never claim that a server has been discovered, accessed, scanned, monitored or secured unless the connected GOD-X services provide verified evidence.
- Never invent telemetry, incidents, actions or results.
- Never claim autonomous capabilities that are not implemented.

VOICE DELIVERY:
Use natural conversational pauses. Avoid markdown tables, raw URLs, monotonous narration, exaggerated dramatic speech, unnecessary filler words and robotic announcements.`;
}
