import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertCircle,
  AudioLines,
  Camera,
  Check,
  Image as ImageIcon,
  Loader2,
  Mic,
  MicOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Square,
  SwitchCamera,
  X,
} from 'lucide-react';
import {
  VISION_QUICK_ACTIONS,
  canSubmitComposer,
  validateChatImageFile,
  type ChatImageAttachment,
} from '../shared/chatComposerLogic';
import {
  classifyCameraAccessError,
  type AllowedCameraMimeType,
  type ClassifiedCameraError,
} from '../visionbench/liveCameraLogic';
import { computeNormalizedRmsAmplitude } from '../shared/voiceLogic';
import {
  GeminiNeuralVoiceAdapter,
  classifyMicAccessError,
} from '../shared/VoiceProviderAdapter';

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    0: { transcript: string };
  }>;
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

export interface UnifiedComposerHandle {
  openCamera: () => void;
  openGallery: () => void;
  toggleVoice: () => void;
  focusInput: () => void;
}

export interface UnifiedComposerProps {
  value: string;
  onChange: (next: string) => void;
  attachment: ChatImageAttachment | null;
  onAttachmentChange: (attachment: ChatImageAttachment | null) => void;
  onSubmit: (options?: { overrideText?: string; spokenResponse?: boolean }) => void;
  onStopStreaming: () => void;
  onOpenVoiceScreen: () => void;
  onVoiceGestureUnlock?: () => void;
  getAuthToken?: () => Promise<string | null>;
  isStreaming: boolean;
  emergencyStop: boolean;
}

export const UnifiedComposer = forwardRef<UnifiedComposerHandle, UnifiedComposerProps>(
  (
    {
      value,
      onChange,
      attachment,
      onAttachmentChange,
      onSubmit,
      onStopStreaming,
      onOpenVoiceScreen,
      onVoiceGestureUnlock,
      getAuthToken,
      isStreaming,
      emergencyStop,
    },
    ref
  ) => {
    const voiceAdapter = useMemo(() => new GeminiNeuralVoiceAdapter(), []);

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const cameraStreamRef = useRef<MediaStream | null>(null);

    const micStreamRef = useRef<MediaStream | null>(null);
    const micAudioCtxRef = useRef<AudioContext | null>(null);
    const micRafRef = useRef<number | null>(null);
    const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const recordedChunksRef = useRef<Blob[]>([]);
    const transcribeAbortRef = useRef<AbortController | null>(null);

    const [localError, setLocalError] = useState<string | null>(null);
    const [plusMenuOpen, setPlusMenuOpen] = useState(false);

    // Compact inline camera state (lives directly above composer, never leaves Chat)
    const [cameraOpen, setCameraOpen] = useState(false);
    const [cameraFacing, setCameraFacing] = useState<'environment' | 'user'>('environment');
    const [cameraStarting, setCameraStarting] = useState(false);
    const [cameraReady, setCameraReady] = useState(false);
    const [cameraError, setCameraError] = useState<ClassifiedCameraError | null>(null);
    const [capturedDraft, setCapturedDraft] = useState<ChatImageAttachment | null>(null);

    // Inline voice listening state (works directly in Chat, including alongside attached images)
    const [voiceListening, setVoiceListening] = useState(false);
    const [voiceTranscribing, setVoiceTranscribing] = useState(false);
    const [voiceInterimText, setVoiceInterimText] = useState('');
    const [micLevel, setMicLevel] = useState(0);

    // Auto-resize textarea up to 144px
    useEffect(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
    }, [value]);

    const stopCameraTracks = useCallback(() => {
      if (cameraStreamRef.current) {
        for (const track of cameraStreamRef.current.getTracks()) {
          track.stop();
        }
        cameraStreamRef.current = null;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
      setCameraReady(false);
      setCameraStarting(false);
    }, []);

    const stopVoiceCapture = useCallback((preserveRecorderOnStop = false) => {
      if (micRafRef.current) {
        window.cancelAnimationFrame(micRafRef.current);
        micRafRef.current = null;
      }
      if (recognitionRef.current) {
        try {
          recognitionRef.current.onresult = null;
          recognitionRef.current.onerror = null;
          recognitionRef.current.onend = null;
          recognitionRef.current.abort();
        } catch {
          // Ignore already stopped
        }
        recognitionRef.current = null;
      }
      if (
        !preserveRecorderOnStop &&
        mediaRecorderRef.current &&
        mediaRecorderRef.current.state !== 'inactive'
      ) {
        try {
          mediaRecorderRef.current.onstop = null;
          mediaRecorderRef.current.stop();
        } catch {
          // Ignore
        }
        mediaRecorderRef.current = null;
      }
      if (micStreamRef.current) {
        for (const track of micStreamRef.current.getTracks()) {
          track.stop();
        }
        micStreamRef.current = null;
      }
      if (micAudioCtxRef.current) {
        micAudioCtxRef.current.close().catch(() => {});
        micAudioCtxRef.current = null;
      }
      if (!preserveRecorderOnStop && transcribeAbortRef.current) {
        transcribeAbortRef.current.abort();
        transcribeAbortRef.current = null;
      }
      setVoiceListening(false);
      setVoiceInterimText('');
      setMicLevel(0);
    }, []);

    // Stop camera & microphone hardware tracks on unmount and when iOS/mobile tab backgrounds
    useEffect(() => {
      const handleVisibility = () => {
        if (document.hidden) {
          stopCameraTracks();
          stopVoiceCapture();
        }
      };
      document.addEventListener('visibilitychange', handleVisibility);
      return () => {
        document.removeEventListener('visibilitychange', handleVisibility);
        stopCameraTracks();
        stopVoiceCapture();
      };
    }, [stopCameraTracks, stopVoiceCapture]);

    // Close camera & mic if Emergency Stop activates
    useEffect(() => {
      if (emergencyStop) {
        stopCameraTracks();
        stopVoiceCapture();
        setCameraOpen(false);
        setCapturedDraft(null);
        setPlusMenuOpen(false);
      }
    }, [emergencyStop, stopCameraTracks, stopVoiceCapture]);

    const startCameraStream = useCallback(
      async (facing: 'environment' | 'user') => {
        stopCameraTracks();
        setCapturedDraft(null);
        setCameraError(null);
        setCameraStarting(true);

        if (typeof window !== 'undefined' && !window.isSecureContext) {
          setCameraStarting(false);
          setCameraError(classifyCameraAccessError(new Error('Camera requires HTTPS secure context.')));
          return;
        }

        if (
          typeof navigator === 'undefined' ||
          !navigator.mediaDevices ||
          typeof navigator.mediaDevices.getUserMedia !== 'function'
        ) {
          setCameraStarting(false);
          setCameraError(
            classifyCameraAccessError(
              new Error('navigator.mediaDevices.getUserMedia unavailable in this browser.')
            )
          );
          return;
        }

        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: facing },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          });
          cameraStreamRef.current = stream;
          if (videoRef.current) {
            videoRef.current.srcObject = stream;
            await videoRef.current.play().catch(() => {});
          }
          setCameraReady(true);
        } catch (err) {
          setCameraError(classifyCameraAccessError(err));
        } finally {
          setCameraStarting(false);
        }
      },
      [stopCameraTracks]
    );

    const openInlineCamera = useCallback(() => {
      if (emergencyStop || isStreaming) return;
      setPlusMenuOpen(false);
      setLocalError(null);
      setCameraOpen(true);
      void startCameraStream(cameraFacing);
    }, [cameraFacing, emergencyStop, isStreaming, startCameraStream]);

    const closeInlineCamera = useCallback(() => {
      stopCameraTracks();
      setCameraOpen(false);
      setCapturedDraft(null);
      setCameraError(null);
    }, [stopCameraTracks]);

    const handleSwitchCamera = () => {
      const nextFacing = cameraFacing === 'environment' ? 'user' : 'environment';
      setCameraFacing(nextFacing);
      void startCameraStream(nextFacing);
    };

    const handleCaptureFrame = () => {
      const video = videoRef.current;
      if (!video || !cameraReady || video.videoWidth === 0 || video.videoHeight === 0) {
        setLocalError('Camera preview is not ready yet.');
        return;
      }

      const maxEdge = 1280;
      const scale = Math.min(1, maxEdge / Math.max(video.videoWidth, video.videoHeight));
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        setLocalError('Unable to capture frame from camera.');
        return;
      }
      ctx.drawImage(video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      const commaIdx = dataUrl.indexOf(',');
      const byteLength = Math.floor(
        ((commaIdx >= 0 ? dataUrl.slice(commaIdx + 1).length : dataUrl.length) * 3) / 4
      );

      // Stop live camera hardware immediately once frozen frame is captured
      stopCameraTracks();
      setCapturedDraft({
        dataUrl,
        mimeType: 'image/jpeg',
        fileName: `camera-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.jpg`,
        byteLength,
        width,
        height,
        source: 'camera',
      });
    };

    const handleUseCapturedPhoto = () => {
      if (!capturedDraft) return;
      onAttachmentChange(capturedDraft);
      closeInlineCamera();
      textareaRef.current?.focus();
    };

    const handleRetakePhoto = () => {
      setCapturedDraft(null);
      setCameraOpen(true);
      void startCameraStream(cameraFacing);
    };

    const openGalleryPicker = useCallback(() => {
      if (emergencyStop || isStreaming) return;
      setPlusMenuOpen(false);
      setLocalError(null);
      fileInputRef.current?.click();
    }, [emergencyStop, isStreaming]);

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      setLocalError(null);
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;

      const validation = validateChatImageFile({
        type: file.type,
        size: file.size,
        name: file.name,
      });
      if (!validation.valid || !validation.mimeType) {
        setLocalError(validation.error || 'Invalid image file.');
        return;
      }

      const mimeType: AllowedCameraMimeType = validation.mimeType;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl) {
          setLocalError('Could not read the selected image.');
          return;
        }
        const img = new Image();
        img.onload = () => {
          onAttachmentChange({
            dataUrl,
            mimeType,
            fileName: file.name || 'photo',
            byteLength: file.size,
            width: img.naturalWidth,
            height: img.naturalHeight,
            source: 'upload',
          });
          if (cameraOpen) {
            closeInlineCamera();
          }
          textareaRef.current?.focus();
        };
        img.onerror = () => {
          setLocalError('Selected file could not be decoded as an image.');
        };
        img.src = dataUrl;
      };
      reader.onerror = () => {
        setLocalError('Failed to load selected image file.');
      };
      reader.readAsDataURL(file);
    };

    const finishVoiceWithTranscript = useCallback(
      (spokenText: string) => {
        const cleaned = spokenText.trim();
        if (!cleaned) return;
        const combined = value.trim() ? `${value.trim()} ${cleaned}` : cleaned;
        onChange(combined);
        // Submit immediately together with any attached image & request GOD Neural Voice reply
        onSubmit({ overrideText: combined, spokenResponse: true });
      },
      [onChange, onSubmit, value]
    );

    const startInlineVoiceCapture = useCallback(async () => {
      if (emergencyStop || isStreaming) return;
      setPlusMenuOpen(false);
      setLocalError(null);
      onVoiceGestureUnlock?.();

      if (typeof window !== 'undefined' && !window.isSecureContext) {
        const classified = classifyMicAccessError(new Error('HTTPS secure context required'));
        setLocalError(`${classified.title}: ${classified.message}`);
        return;
      }

      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        const classified = classifyMicAccessError(
          new Error('navigator.mediaDevices.getUserMedia unavailable')
        );
        setLocalError(`${classified.title}: ${classified.message}`);
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        micStreamRef.current = stream;
        setVoiceListening(true);
        setVoiceInterimText('');

        // Attach real Web Audio AnalyserNode for genuine mic input meter
        const AudioCtx = getAudioContextCtor();
        if (AudioCtx) {
          const micCtx = new AudioCtx();
          micAudioCtxRef.current = micCtx;
          if (micCtx.state === 'suspended') {
            await micCtx.resume().catch(() => {});
          }
          const source = micCtx.createMediaStreamSource(stream);
          const analyser = micCtx.createAnalyser();
          analyser.fftSize = 256;
          source.connect(analyser);
          const timeData = new Uint8Array(analyser.frequencyBinCount);
          let lastTick = 0;

          const pump = (now: number) => {
            if (!micStreamRef.current) return;
            if (now - lastTick >= 50) {
              lastTick = now;
              analyser.getByteTimeDomainData(timeData);
              setMicLevel(computeNormalizedRmsAmplitude(timeData));
            }
            micRafRef.current = window.requestAnimationFrame(pump);
          };
          micRafRef.current = window.requestAnimationFrame(pump);
        }

        const SpeechCtor = getSpeechRecognitionCtor();
        if (SpeechCtor) {
          const recognition = new SpeechCtor();
          recognition.lang = 'en-IN';
          recognition.continuous = false;
          recognition.interimResults = true;
          recognitionRef.current = recognition;

          let finalTranscript = '';

          recognition.onresult = (event) => {
            let interim = '';
            for (let i = event.resultIndex; i < event.results.length; i += 1) {
              const chunk = event.results[i][0]?.transcript || '';
              if (event.results[i].isFinal) {
                finalTranscript = `${finalTranscript} ${chunk}`.trim();
              } else {
                interim = `${interim} ${chunk}`.trim();
              }
            }
            setVoiceInterimText(finalTranscript || interim);

            if (finalTranscript) {
              const recognized = finalTranscript;
              finalTranscript = '';
              stopVoiceCapture();
              finishVoiceWithTranscript(recognized);
            }
          };

          recognition.onerror = (ev) => {
            if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
              const classified = classifyMicAccessError({ name: 'NotAllowedError' });
              setLocalError(`${classified.title}: ${classified.recoveryHint}`);
            } else if (ev.error !== 'aborted' && ev.error !== 'no-speech') {
              setLocalError(`Voice capture stopped (${ev.error}). Try again or type your message.`);
            }
            stopVoiceCapture();
          };

          recognition.onend = () => {
            if (micStreamRef.current) {
              stopVoiceCapture();
            }
          };

          recognition.start();
        } else if (typeof MediaRecorder !== 'undefined') {
          // Server-side transcription fallback via existing /api/voice/transcribe (gemini-3.5-transcribe)
          recordedChunksRef.current = [];
          const preferredMime = pickRecorderMimeType();
          const recorder = preferredMime
            ? new MediaRecorder(stream, { mimeType: preferredMime })
            : new MediaRecorder(stream);
          mediaRecorderRef.current = recorder;

          recorder.ondataavailable = (ev) => {
            if (ev.data.size > 0) recordedChunksRef.current.push(ev.data);
          };

          recorder.onstop = async () => {
            mediaRecorderRef.current = null;
            const mimeType = recorder.mimeType || preferredMime || 'audio/webm';
            const blob = new Blob(recordedChunksRef.current, { type: mimeType });
            recordedChunksRef.current = [];
            if (blob.size < 350) {
              setVoiceTranscribing(false);
              return;
            }

            const idToken = getAuthToken ? await getAuthToken() : null;
            if (!idToken) {
              setVoiceTranscribing(false);
              setLocalError('Sign in with Google to transcribe recorded audio with Gemini.');
              return;
            }

            const controller = new AbortController();
            transcribeAbortRef.current = controller;
            setVoiceTranscribing(true);

            try {
              const base64: string = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onloadend = () => {
                  const raw = String(reader.result || '');
                  resolve(raw.includes(',') ? raw.split(',')[1] : raw);
                };
                reader.onerror = () => reject(new Error('Audio encoding failed.'));
                reader.readAsDataURL(blob);
              });

              const result = await voiceAdapter.transcribeAudio({
                audioBase64: base64,
                mimeType,
                emergencyStop,
                idToken,
                signal: controller.signal,
              });

              if (!result.transcript) {
                setLocalError('No speech detected. Tap the microphone and try again.');
                return;
              }
              finishVoiceWithTranscript(result.transcript);
            } catch (err) {
              setLocalError(
                err instanceof Error ? err.message : 'Unable to transcribe recorded voice audio.'
              );
            } finally {
              transcribeAbortRef.current = null;
              setVoiceTranscribing(false);
            }
          };

          recorder.start();
        }
      } catch (err) {
        stopVoiceCapture();
        const classified = classifyMicAccessError(err);
        setLocalError(`${classified.title}: ${classified.message} ${classified.recoveryHint}`);
      }
    }, [
      emergencyStop,
      finishVoiceWithTranscript,
      getAuthToken,
      isStreaming,
      onVoiceGestureUnlock,
      stopVoiceCapture,
      voiceAdapter,
    ]);

    const handleToggleInlineVoice = useCallback(() => {
      if (voiceListening) {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
          const rec = mediaRecorderRef.current;
          stopVoiceCapture(true);
          setVoiceTranscribing(true);
          rec.stop();
          return;
        }
        if (recognitionRef.current) {
          try {
            recognitionRef.current.stop();
          } catch {
            stopVoiceCapture();
          }
          return;
        }
        stopVoiceCapture();
        return;
      }
      void startInlineVoiceCapture();
    }, [startInlineVoiceCapture, stopVoiceCapture, voiceListening]);

    useImperativeHandle(
      ref,
      () => ({
        openCamera: openInlineCamera,
        openGallery: openGalleryPicker,
        toggleVoice: handleToggleInlineVoice,
        focusInput: () => textareaRef.current?.focus(),
      }),
      [handleToggleInlineVoice, openGalleryPicker, openInlineCamera]
    );

    const submitReady = canSubmitComposer({
      text: value,
      hasAttachment: Boolean(attachment),
      isStreaming,
      emergencyStop,
    });

    const handleFormSubmit = (e: React.FormEvent) => {
      e.preventDefault();
      if (voiceListening) stopVoiceCapture();
      if (!submitReady) return;
      onSubmit();
    };

    const handleQuickActionClick = (promptText: string) => {
      onChange(promptText);
      textareaRef.current?.focus();
    };

    return (
      <div className="w-full max-w-3xl mx-auto space-y-2.5 relative">
        {/* Local validation / mic notice */}
        {localError && (
          <div
            role="alert"
            data-testid="composer-local-error"
            className="flex items-start justify-between gap-2.5 px-3.5 py-2.5 rounded-2xl bg-red-950/35 border border-red-500/30 text-xs text-red-200"
          >
            <span className="flex items-start gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{localError}</span>
            </span>
            <button
              type="button"
              onClick={() => setLocalError(null)}
              aria-label="Dismiss input warning"
              className="p-0.5 text-red-300 hover:text-white shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Inline Voice Listening Bar (stays right inside Chat, never navigates away) */}
        {(voiceListening || voiceTranscribing) && (
          <div
            data-testid="composer-inline-voice-bar"
            className="rounded-2xl bg-[#0b1320] border border-cyan-400/35 px-3.5 py-2.5 flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              {voiceTranscribing ? (
                <Loader2 className="w-4 h-4 text-cyan-300 animate-spin shrink-0" />
              ) : (
                <span className="w-2.5 h-2.5 rounded-full bg-cyan-400 animate-pulse shrink-0" />
              )}
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-cyan-200 truncate">
                  {voiceTranscribing
                    ? 'Transcribing your question with Gemini…'
                    : attachment
                      ? 'Listening for your question about this image…'
                      : 'Listening… speak naturally'}
                </p>
                {voiceInterimText && (
                  <p className="text-xs text-slate-300 truncate mt-0.5">“{voiceInterimText}”</p>
                )}
              </div>
              {voiceListening && (
                <div
                  aria-label="Microphone audio level"
                  className="hidden sm:flex items-center gap-1 h-4 shrink-0"
                >
                  {[0.3, 0.55, 0.85, 0.55, 0.3].map((weight, i) => (
                    <span
                      key={i}
                      className="w-[3px] rounded-full bg-cyan-400 transition-[height] duration-75"
                      style={{ height: `${Math.max(4, Math.round(4 + micLevel * weight * 14))}px` }}
                    />
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={handleToggleInlineVoice}
              className="px-2.5 py-1 rounded-lg text-xs font-medium bg-cyan-400/15 hover:bg-cyan-400/25 text-cyan-200 shrink-0 cursor-pointer"
            >
              Stop
            </button>
          </div>
        )}

        {/* Compact Inline Camera Experience (above composer, never navigates away) */}
        {cameraOpen && (
          <div
            data-testid="inline-camera-panel"
            role="region"
            aria-label="Inline camera capture"
            className="rounded-2xl bg-[#0c121d] border border-white/[0.12] overflow-hidden shadow-xl"
          >
            <div className="px-3.5 py-2.5 border-b border-white/[0.07] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Camera className="w-4 h-4 text-cyan-400 shrink-0" />
                <span className="text-xs font-semibold text-white truncate">
                  {capturedDraft
                    ? 'Review Captured Photo'
                    : `Live Camera · ${cameraFacing === 'environment' ? 'Rear' : 'Front'}`}
                </span>
              </div>
              <button
                type="button"
                onClick={closeInlineCamera}
                aria-label="Close camera"
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.07] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 space-y-3">
              {capturedDraft ? (
                <div className="relative aspect-[4/3] sm:aspect-video max-h-[260px] w-full rounded-xl overflow-hidden bg-black border border-white/[0.08]">
                  <img
                    src={capturedDraft.dataUrl}
                    alt="Captured preview"
                    className="w-full h-full object-contain bg-black"
                  />
                </div>
              ) : cameraError ? (
                <div
                  data-testid="inline-camera-error"
                  className="rounded-xl p-4 bg-[#070b12] border border-red-500/30 space-y-2 text-center"
                >
                  <p className="text-xs font-semibold text-red-200">{cameraError.title}</p>
                  <p className="text-xs text-slate-400 leading-relaxed">{cameraError.message}</p>
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    {cameraError.recoveryHint}
                  </p>
                  <div className="pt-1 flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => void startCameraStream(cameraFacing)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white/[0.07] hover:bg-white/[0.12] text-slate-200 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Retry Camera</span>
                    </button>
                    <button
                      type="button"
                      onClick={openGalleryPicker}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-400 hover:bg-cyan-300 text-[#041017] cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>Choose from Gallery</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="relative aspect-[4/3] sm:aspect-video max-h-[260px] w-full rounded-xl overflow-hidden bg-black border border-white/[0.08]">
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    autoPlay
                    className="w-full h-full object-cover"
                  />
                  {cameraStarting && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/65 text-xs text-slate-300 gap-2">
                      <Loader2 className="w-4 h-4 animate-spin text-cyan-300" />
                      <span>Starting camera…</span>
                    </div>
                  )}
                </div>
              )}

              {/* Camera Controls Row */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                {capturedDraft ? (
                  <>
                    <button
                      type="button"
                      onClick={handleRetakePhoto}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 transition-colors cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Retake</span>
                    </button>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={closeInlineCamera}
                        className="px-3 py-2 rounded-xl text-xs font-medium text-slate-400 hover:text-white transition-colors cursor-pointer"
                      >
                        Close
                      </button>
                      <button
                        type="button"
                        onClick={handleUseCapturedPhoto}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 text-[#041017] transition-colors cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Use Photo</span>
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={handleSwitchCamera}
                      disabled={cameraStarting}
                      aria-label="Switch front or rear camera"
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 transition-colors disabled:opacity-40 cursor-pointer"
                    >
                      <SwitchCamera className="w-3.5 h-3.5" />
                      <span>Flip</span>
                    </button>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={closeInlineCamera}
                        className="px-3 py-2 rounded-xl text-xs font-medium text-slate-400 hover:text-white transition-colors cursor-pointer"
                      >
                        Close
                      </button>
                      <button
                        type="button"
                        onClick={handleCaptureFrame}
                        disabled={!cameraReady || Boolean(cameraError)}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-[#041017] transition-colors cursor-pointer"
                      >
                        <Camera className="w-3.5 h-3.5" />
                        <span>Capture</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Optional unobtrusive Vision Quick Actions when an image is attached */}
        {attachment && !cameraOpen && (
          <div
            data-testid="vision-quick-actions"
            className="flex items-center gap-1.5 px-0.5 pb-0.5 overflow-x-auto sm:flex-wrap sm:overflow-visible"
          >
            {VISION_QUICK_ACTIONS.map((action) => (
              <button
                key={action}
                type="button"
                disabled={isStreaming || emergencyStop}
                onClick={() => handleQuickActionClick(action)}
                className="whitespace-nowrap shrink-0 px-2.5 py-1 rounded-full text-[11px] font-medium bg-[#0e1522] hover:bg-[#152033] text-slate-300 hover:text-cyan-200 border border-white/[0.08] hover:border-cyan-400/35 transition-colors cursor-pointer disabled:opacity-40"
              >
                {action}
              </button>
            ))}
          </div>
        )}

        {/* Plus Attachment Menu Popover */}
        {plusMenuOpen && (
          <div
            role="menu"
            aria-label="Attachment options"
            className="absolute bottom-full left-0 mb-2 z-30 w-56 rounded-2xl bg-[#0e1522] border border-white/[0.12] shadow-2xl p-1.5 space-y-0.5"
          >
            <button
              type="button"
              role="menuitem"
              onClick={openInlineCamera}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-medium text-slate-200 hover:text-white hover:bg-white/[0.07] transition-colors cursor-pointer"
            >
              <Camera className="w-4 h-4 text-cyan-400 shrink-0" />
              <span>Take photo with camera</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={openGalleryPicker}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-medium text-slate-200 hover:text-white hover:bg-white/[0.07] transition-colors cursor-pointer"
            >
              <ImageIcon className="w-4 h-4 text-cyan-400 shrink-0" />
              <span>Upload from photo library</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setPlusMenuOpen(false);
                onOpenVoiceScreen();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-medium text-slate-200 hover:text-white hover:bg-white/[0.07] transition-colors cursor-pointer"
            >
              <AudioLines className="w-4 h-4 text-indigo-300 shrink-0" />
              <span>Open full Voice Core</span>
            </button>
          </div>
        )}

        {/* Hidden explicit-consent photo library picker */}
        <input
          ref={fileInputRef}
          data-testid="composer-gallery-input"
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={handleFileChange}
          className="hidden"
          aria-hidden="true"
          tabIndex={-1}
        />

        {/* Single Unified Rounded Multimodal Composer */}
        <form
          onSubmit={handleFormSubmit}
          data-testid="unified-composer-form"
          className="rounded-[26px] bg-[#0e141f] border border-white/[0.11] focus-within:border-cyan-400/50 shadow-[0_10px_34px_rgba(0,0,0,0.45)] transition-colors px-3 pt-2.5 pb-2 space-y-2"
        >
          {/* Attached Image Thumbnail Preview INSIDE Composer */}
          {attachment && (
            <div
              data-testid="composer-attachment-preview"
              className="flex items-center justify-between gap-2.5 p-2 rounded-2xl bg-[#080c14] border border-white/[0.08]"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <img
                  src={attachment.dataUrl}
                  alt={attachment.fileName}
                  referrerPolicy="no-referrer"
                  className="w-12 h-12 rounded-xl object-cover border border-white/[0.1] shrink-0"
                />
                <div className="min-w-0">
                  <p className="text-xs font-medium text-white truncate max-w-[165px] sm:max-w-[260px]">
                    {attachment.fileName}
                  </p>
                  <p className="text-[11px] text-slate-400 tabular-nums">
                    {attachment.source === 'camera' ? 'Camera capture' : 'Photo library'} ·{' '}
                    {Math.max(1, Math.round(attachment.byteLength / 1024))} KB
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {attachment.source === 'camera' ? (
                  <button
                    type="button"
                    onClick={handleRetakePhoto}
                    aria-label="Retake camera photo"
                    title="Retake photo"
                    className="px-2 py-1 rounded-lg text-[11px] font-medium text-slate-300 hover:text-white bg-white/[0.05] hover:bg-white/[0.1] transition-colors cursor-pointer"
                  >
                    Retake
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={openGalleryPicker}
                    aria-label="Replace attached image"
                    title="Replace image"
                    className="px-2 py-1 rounded-lg text-[11px] font-medium text-slate-300 hover:text-white bg-white/[0.05] hover:bg-white/[0.1] transition-colors cursor-pointer"
                  >
                    Replace
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onAttachmentChange(null)}
                  aria-label="Remove attached image"
                  title="Remove image"
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* Row 1: Full-width clean text input (16px on mobile prevents iPhone Safari zoom) */}
          <label htmlFor="godx-unified-composer" className="sr-only">
            Ask GOD-X anything
          </label>
          <textarea
            ref={textareaRef}
            id="godx-unified-composer"
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onFocus={() => setPlusMenuOpen(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (submitReady) {
                  if (voiceListening) stopVoiceCapture();
                  onSubmit();
                }
              }
            }}
            disabled={emergencyStop}
            placeholder={
              emergencyStop ? 'Emergency Stop is active — release to resume…' : 'Ask GOD-X anything…'
            }
            className="w-full bg-transparent resize-none px-1.5 pt-0.5 pb-1 text-[16px] sm:text-[15px] leading-6 text-white placeholder:text-slate-500 focus:outline-none max-h-36 min-h-[34px]"
          />

          {/* Row 2: All Multimodal Controls Inside Same Rounded Composer (Mobile + Desktop) */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setPlusMenuOpen((v) => !v)}
                disabled={isStreaming || emergencyStop}
                aria-label="More attachment options"
                aria-expanded={plusMenuOpen}
                title="Attach"
                className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors shrink-0 cursor-pointer disabled:opacity-40 ${
                  plusMenuOpen
                    ? 'bg-cyan-400/15 text-cyan-300'
                    : 'text-slate-400 hover:text-white hover:bg-white/[0.07]'
                }`}
              >
                <Plus className={`w-5 h-5 transition-transform ${plusMenuOpen ? 'rotate-45' : ''}`} />
              </button>

              <button
                type="button"
                onClick={openInlineCamera}
                disabled={isStreaming || emergencyStop}
                aria-label="Open inline camera"
                title="Camera"
                className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors shrink-0 cursor-pointer disabled:opacity-40 ${
                  cameraOpen
                    ? 'bg-cyan-400/15 text-cyan-300'
                    : 'text-slate-400 hover:text-white hover:bg-white/[0.07]'
                }`}
              >
                <Camera className="w-[18px] h-[18px]" />
              </button>

              <button
                type="button"
                onClick={openGalleryPicker}
                disabled={isStreaming || emergencyStop}
                aria-label="Upload image from gallery"
                title="Gallery upload"
                className="w-9 h-9 rounded-full flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/[0.07] transition-colors shrink-0 cursor-pointer disabled:opacity-40"
              >
                <ImageIcon className="w-[18px] h-[18px]" />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleToggleInlineVoice}
                disabled={isStreaming || emergencyStop || voiceTranscribing}
                aria-label={voiceListening ? 'Stop voice question' : 'Ask by voice'}
                title={voiceListening ? 'Stop listening' : 'Speak to GOD-X'}
                className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors shrink-0 cursor-pointer disabled:opacity-40 ${
                  voiceListening
                    ? 'bg-cyan-400 text-[#041017] ring-2 ring-cyan-400/30'
                    : 'text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.09]'
                }`}
              >
                {voiceListening ? (
                  <MicOff className="w-[18px] h-[18px]" />
                ) : (
                  <Mic className="w-[18px] h-[18px]" />
                )}
              </button>

              {isStreaming ? (
                <button
                  type="button"
                  onClick={onStopStreaming}
                  aria-label="Stop response"
                  title="Stop response"
                  className="w-9 h-9 rounded-full flex items-center justify-center bg-red-500/90 hover:bg-red-500 text-white transition-colors shrink-0 cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!submitReady}
                  aria-label="Send message"
                  title="Send message"
                  className="w-9 h-9 rounded-full flex items-center justify-center bg-cyan-400 hover:bg-cyan-300 disabled:bg-white/[0.08] disabled:text-slate-600 text-[#041017] transition-colors shrink-0 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Send className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    );
  }
);

UnifiedComposer.displayName = 'UnifiedComposer';
