/**
 * Voice input.
 *
 * Default provider is `native`: the browser/webview built-in Web Speech API
 * (`SpeechRecognition` / `webkitSpeechRecognition`). It runs on the device's own
 * speech engine and needs no API key, so voice input works out of the box.
 *
 * The cloud providers (soniox / whisper-api / deepgram) remain available via
 * even-toolkit's STTEngine for users who paste an API key, and are used as an
 * automatic fallback when the native engine is unavailable (e.g. some webviews).
 */

import type { Store } from '../state/store';

let engine: any = null;
let nativeRecognition: any = null;
let activeStore: Store | null = null;
let committedTranscript = '';
let interimTranscript = '';
let nativeManualStop = false;

const VALID_PROVIDERS = ['native', 'soniox', 'whisper-api', 'deepgram'] as const;
const CLOUD_PROVIDERS = ['soniox', 'whisper-api', 'deepgram'] as const;
const DEFAULT_PROVIDER = 'native';

function normalizeProvider(provider?: string | null): string {
  if (provider && (VALID_PROVIDERS as readonly string[]).includes(provider)) return provider;
  return DEFAULT_PROVIDER;
}

function normalizeTranscriptText(text?: string | null): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function mergeTranscript(base: string, next: string): string {
  const normalizedBase = normalizeTranscriptText(base);
  const normalizedNext = normalizeTranscriptText(next);

  if (!normalizedBase) return normalizedNext;
  if (!normalizedNext) return normalizedBase;
  if (normalizedNext.startsWith(normalizedBase)) return normalizedNext;
  if (normalizedBase.endsWith(normalizedNext)) return normalizedBase;
  return `${normalizedBase} ${normalizedNext}`.trim();
}

/** The browser/webview Web Speech API constructor, if this runtime exposes one. */
function getSpeechRecognitionCtor(): any {
  if (typeof window === 'undefined') return null;
  const w = window as any;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

/** True when the native (no-key) Web Speech engine is usable in this runtime. */
export function isNativeVoiceAvailable(): boolean {
  return getSpeechRecognitionCtor() != null;
}

/** Pick a cloud provider that has an API key configured, for native fallback. */
function findConfiguredCloudProvider(settings: any): { provider: string; apiKey: string } | null {
  const keyByProvider: Record<string, string | undefined> = {
    soniox: settings.sttApiKeySoniox,
    'whisper-api': settings.sttApiKeyWhisper,
    deepgram: settings.sttApiKeyDeepgram,
  };
  for (const provider of CLOUD_PROVIDERS) {
    const apiKey = (keyByProvider[provider] ?? '').trim();
    if (apiKey) return { provider, apiKey };
  }
  return null;
}

/** Check if voice is available (always true — a provider is always resolvable). */
export function isVoiceAvailable(): boolean {
  return true;
}

export async function startVoiceCapture(store: Store): Promise<void> {
  if (engine || nativeRecognition) {
    stopVoiceCapture();
  }

  activeStore = store;
  committedTranscript = '';
  interimTranscript = '';
  const settings = store.getState().settings;
  const provider = normalizeProvider(settings.sttProvider);
  const language = settings.voiceLang ?? 'en-US';

  store.dispatch({ type: 'VOICE_START' });

  if (provider === 'native') {
    if (isNativeVoiceAvailable()) {
      startNativeCapture(store, language);
      return;
    }
    // Native engine unavailable in this runtime — fall back to a cloud provider
    // only if the user has already configured an API key for one.
    const fallback = findConfiguredCloudProvider(settings);
    if (!fallback) {
      store.dispatch({
        type: 'VOICE_ERROR',
        error: 'On-device speech not available here. Add a cloud STT key in Settings.',
      });
      return;
    }
    await startCloudCapture(store, fallback.provider, fallback.apiKey, language);
    return;
  }

  // Explicit cloud provider selected.
  const apiKey = settings.sttApiKey?.trim();
  if (!apiKey) {
    store.dispatch({ type: 'VOICE_ERROR', error: `${provider} API key missing` });
    return;
  }
  await startCloudCapture(store, provider, apiKey, language);
}

/** Native, no-key path: the browser/webview Web Speech API. */
function startNativeCapture(store: Store, language: string): void {
  const SpeechRecognitionCtor = getSpeechRecognitionCtor();
  if (!SpeechRecognitionCtor) {
    store.dispatch({ type: 'VOICE_ERROR', error: 'Speech recognition unsupported' });
    return;
  }

  try {
    nativeManualStop = false;
    const recognition = new SpeechRecognitionCtor();
    recognition.lang = language;
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (event: any) => {
      if (!activeStore) return;
      let finalText = '';
      let interimText = '';
      for (let i = 0; i < event.results.length; i += 1) {
        const result = event.results[i];
        const transcript = result[0]?.transcript ?? '';
        if (result.isFinal) finalText += `${transcript} `;
        else interimText += transcript;
      }
      committedTranscript = normalizeTranscriptText(finalText);
      interimTranscript = normalizeTranscriptText(interimText);
      activeStore.dispatch({
        type: 'VOICE_INTERIM',
        text: mergeTranscript(committedTranscript, interimTranscript),
      });
    };

    recognition.onerror = (event: any) => {
      // `no-speech` / `aborted` are benign during normal use; ignore those.
      if (event?.error === 'no-speech' || event?.error === 'aborted') return;
      activeStore?.dispatch({
        type: 'VOICE_ERROR',
        error: event?.error ? `Speech error: ${event.error}` : 'Speech recognition failed',
      });
    };

    recognition.onend = () => {
      // The engine stops itself after a pause; keep listening until the user
      // confirms or cancels (matching the cloud streaming behaviour).
      if (nativeManualStop || nativeRecognition !== recognition) return;
      try {
        recognition.start();
      } catch {
        /* already started / not restartable — ignore */
      }
    };

    nativeRecognition = recognition;
    recognition.start();
  } catch (error) {
    nativeRecognition = null;
    store.dispatch({
      type: 'VOICE_ERROR',
      error: error instanceof Error ? error.message : 'Failed to start speech recognition',
    });
  }
}

/** Cloud path via even-toolkit STTEngine (requires an API key). */
async function startCloudCapture(
  store: Store,
  provider: string,
  apiKey: string,
  language: string,
): Promise<void> {
  try {
    const { STTEngine } = await import('even-toolkit/stt');

    engine = new STTEngine({
      provider,
      source: 'microphone',
      language,
      apiKey,
    });

    engine.onTranscript((t: { text: string; isFinal: boolean }) => {
      if (!activeStore) return;
      const nextText = normalizeTranscriptText(t.text);
      if (t.isFinal) {
        committedTranscript = mergeTranscript(committedTranscript, nextText);
        interimTranscript = '';
        activeStore.dispatch({ type: 'VOICE_FINAL', text: committedTranscript });
      } else {
        interimTranscript = nextText;
        activeStore.dispatch({
          type: 'VOICE_INTERIM',
          text: mergeTranscript(committedTranscript, interimTranscript),
        });
      }
    });

    engine.onError((err: { message: string }) => {
      activeStore?.dispatch({ type: 'VOICE_ERROR', error: err.message });
    });

    await engine.start();
  } catch (error) {
    engine = null;
    activeStore?.dispatch({
      type: 'VOICE_ERROR',
      error: error instanceof Error ? error.message : 'Failed to start speech-to-text',
    });
  }
}

export function stopVoiceCapture(): void {
  if (nativeRecognition) {
    nativeManualStop = true;
    try { nativeRecognition.stop(); } catch { /* ignore */ }
    nativeRecognition = null;
  }
  if (engine) {
    try { engine.stop(); } catch { /* ignore */ }
    engine = null;
  }
  activeStore = null;
  committedTranscript = '';
  interimTranscript = '';
}
