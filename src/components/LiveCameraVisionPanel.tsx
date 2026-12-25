import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CameraOff,
  CheckCircle2,
  Clock,
  Eye,
  ImageOff,
  Layers,
  Loader2,
  Lock,
  LogIn,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Sparkles,
  SwitchCamera,
  Trash2,
  Upload,
  Video,
  XCircle,
} from 'lucide-react';
import { useGodWorkspace } from '../context/GodWorkspaceContext';
import {
  ALLOWED_CAMERA_MIME_TYPES,
  CONTINUOUS_INTERVAL_OPTIONS_SEC,
  DEFAULT_CAMERA_QUESTION,
  LIVE_CAMERA_QUICK_PROMPTS,
  MAX_CAMERA_IMAGE_BYTES,
  MAX_CAMERA_QUESTION_LENGTH,
  MAX_CONTINUOUS_FRAMES_PER_SESSION,
  classifyCameraAccessError,
  type AllowedCameraMimeType,
  type ClassifiedCameraError,
  type LiveCameraAnalysisResult,
  type LiveCameraHistoryEntry,
  type LiveCameraMode,
} from '../visionbench/liveCameraLogic';

interface LiveCameraBackendStatus {
  geminiConfigured: boolean;
  configuredModel: string;
  authRequired: boolean;
  allowedMimeTypes: AllowedCameraMimeType[];
  maxImageBytes: number;
  continuousIntervalOptionsSec: number[];
  maxContinuousFramesPerSession: number;
  storesImagesOnServer: boolean;
}

interface CapturedFrameState {
  dataUrl: string;
  mimeType: AllowedCameraMimeType;
  width: number;
  height: number;
  byteLength: number;
  source: 'camera' | 'file_input';
  capturedAt: string;
}

const LOCAL_HISTORY_STORAGE_KEY = 'godx_visionbench_saved_camera_history_v1';

function estimateDataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  return Math.floor((b64.length * 3) / 4);
}

function loadUserSavedLocalHistory(): LiveCameraHistoryEntry[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is LiveCameraHistoryEntry =>
        Boolean(item && typeof item === 'object' && typeof item.id === 'string')
    );
  } catch {
    return [];
  }
}

function persistUserSavedLocalHistory(entries: LiveCameraHistoryEntry[]) {
  try {
    const explicitlySaved = entries.filter((e) => e.persistedLocally).slice(0, 12);
    if (explicitlySaved.length === 0) {
      window.localStorage.removeItem(LOCAL_HISTORY_STORAGE_KEY);
    } else {
      window.localStorage.setItem(LOCAL_HISTORY_STORAGE_KEY, JSON.stringify(explicitlySaved));
    }
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export const LiveCameraVisionPanel: React.FC = () => {
  const { firebaseUser, signInWithGoogle, profile } = useGodWorkspace();

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const continuousInFlightRef = useRef<boolean>(false);

  // Backend status
  const [backendStatus, setBackendStatus] = useState<LiveCameraBackendStatus | null>(null);

  // Camera hardware state (never auto-started without explicit user click)
  const [cameraState, setCameraState] = useState<'idle' | 'starting' | 'active' | 'error'>('idle');
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraError, setCameraError] = useState<ClassifiedCameraError | null>(null);
  const [activeTrackLabel, setActiveTrackLabel] = useState<string>('');

  // Mode & capture state
  const [mode, setMode] = useState<LiveCameraMode>('capture');
  const [capturedFrame, setCapturedFrame] = useState<CapturedFrameState | null>(null);
  const [question, setQuestion] = useState<string>('What do you see?');
  const [requestBoundingBoxes, setRequestBoundingBoxes] = useState<boolean>(true);
  const [showGroundedBoxes, setShowGroundedBoxes] = useState<boolean>(true);

  // Continuous analysis opt-in state (strictly OFF by default)
  const [continuousConsent, setContinuousConsent] = useState<boolean>(false);
  const [continuousIntervalSec, setContinuousIntervalSec] = useState<number>(8);
  const [continuousRunning, setContinuousRunning] = useState<boolean>(false);
  const [continuousCountdownSec, setContinuousCountdownSec] = useState<number>(0);
  const [sessionApiCalls, setSessionApiCalls] = useState<number>(0);

  // Analysis execution & results state
  const [analyzing, setAnalyzing] = useState<boolean>(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [currentAnalysis, setCurrentAnalysis] = useState<LiveCameraAnalysisResult | null>(null);

  // Vision Experiment History (ephemeral in memory unless user explicitly saves an entry)
  const [history, setHistory] = useState<LiveCameraHistoryEntry[]>(() =>
    loadUserSavedLocalHistory()
  );
  const [inspectedHistoryId, setInspectedHistoryId] = useState<string | null>(null);

  // Load live camera capabilities only for a verified Firebase session.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const idToken = firebaseUser ? await firebaseUser.getIdToken() : null;
        if (!active || !idToken) return;
        const res = await fetch('/api/visionbench/live-camera/status', {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        const data = res.ok ? await res.json() : null;
        if (active && data) setBackendStatus(data as LiveCameraBackendStatus);
      } catch {
        // Non-fatal; error surfaces cleanly if user attempts analysis.
      }
    })();
    return () => {
      active = false;
    };
  }, [firebaseUser]);

  // Stop all active camera tracks cleanly
  const stopCamera = useCallback(() => {
    setContinuousRunning(false);
    setContinuousCountdownSec(0);
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track teardown errors
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setActiveTrackLabel('');
    setCameraState('idle');
  }, []);

  // Cleanup camera hardware on unmount
  useEffect(() => {
    return () => {
      if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) {
          try {
            track.stop();
          } catch {
            // Ignore cleanup errors
          }
        }
        streamRef.current = null;
      }
    };
  }, []);

  // Start camera only after explicit user action
  const startCamera = useCallback(
    async (requestedFacing: 'environment' | 'user' = facingMode) => {
      setCameraError(null);
      setAnalysisError(null);

      if (typeof window !== 'undefined' && !window.isSecureContext) {
        setCameraState('error');
        setCameraError(
          classifyCameraAccessError(new Error('Secure context (HTTPS) is required for camera access.'))
        );
        return;
      }

      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        setCameraState('error');
        setCameraError(
          classifyCameraAccessError(new Error('navigator.mediaDevices.getUserMedia is unavailable.'))
        );
        return;
      }

      // Tear down any existing stream before requesting new facingMode
      if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) {
          track.stop();
        }
        streamRef.current = null;
      }

      setCameraState('starting');
      try {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: requestedFacing },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          });
        } catch (firstErr) {
          const errName =
            firstErr && typeof firstErr === 'object' && 'name' in firstErr
              ? String((firstErr as { name?: unknown }).name)
              : '';
          // Fallback to generic video constraint if OverconstrainedError on single-camera hardware
          if (errName === 'OverconstrainedError' || errName === 'ConstraintNotSatisfiedError') {
            stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
          } else {
            throw firstErr;
          }
        }

        streamRef.current = stream;
        const videoTrack = stream.getVideoTracks()[0];
        setActiveTrackLabel(videoTrack?.label || `${requestedFacing} camera`);
        setFacingMode(requestedFacing);
        setCameraState('active');

        // Bind stream to video element (playsInline + muted required for iOS Safari)
        requestAnimationFrame(() => {
          const videoEl = videoRef.current;
          if (videoEl && streamRef.current) {
            videoEl.srcObject = streamRef.current;
            videoEl.play().catch(() => {
              // Safari may defer play briefly; playsInline + autoPlay handles playback
            });
          }
        });
      } catch (err) {
        setCameraState('error');
        setCameraError(classifyCameraAccessError(err));
      }
    },
    [facingMode]
  );

  const handleSwitchCamera = async () => {
    const nextFacing = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextFacing);
    if (cameraState === 'active') {
      await startCamera(nextFacing);
    }
  };

  // Capture a real frame from the live HTMLVideoElement onto an offscreen canvas
  const captureFrameFromVideo = useCallback((): CapturedFrameState | null => {
    const video = videoRef.current;
    if (!video || cameraState !== 'active' || video.readyState < 2 || video.videoWidth === 0) {
      return null;
    }

    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    const byteLength = estimateDataUrlBytes(dataUrl);

    return {
      dataUrl,
      mimeType: 'image/jpeg',
      width,
      height,
      byteLength,
      source: 'camera',
      capturedAt: new Date().toISOString(),
    };
  }, [cameraState]);

  const handleCaptureClick = () => {
    setAnalysisError(null);
    const frame = captureFrameFromVideo();
    if (!frame) {
      setAnalysisError('Camera video stream is not ready yet. Wait a moment and try capturing again.');
      return;
    }
    setCapturedFrame(frame);
    setInspectedHistoryId(null);
    setCurrentAnalysis(null);
  };

  const handleRetake = () => {
    setCapturedFrame(null);
    setCurrentAnalysis(null);
    setInspectedHistoryId(null);
    setAnalysisError(null);
  };

  // Fallback real photo capture/upload (especially useful on iPhone or desktop without live webcam)
  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    setAnalysisError(null);
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const mime = file.type.toLowerCase() as AllowedCameraMimeType;
    if (!ALLOWED_CAMERA_MIME_TYPES.includes(mime)) {
      setAnalysisError(
        `Unsupported file type "${file.type || 'unknown'}". Use JPEG, PNG, or WebP images.`
      );
      return;
    }
    if (file.size > MAX_CAMERA_IMAGE_BYTES) {
      setAnalysisError('Selected image exceeds the 4 MB maximum size limit.');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) {
        setAnalysisError('Could not read the selected image file.');
        return;
      }
      const img = new Image();
      img.onload = () => {
        setCapturedFrame({
          dataUrl,
          mimeType: mime,
          width: img.naturalWidth,
          height: img.naturalHeight,
          byteLength: file.size,
          source: 'file_input',
          capturedAt: new Date().toISOString(),
        });
        setCurrentAnalysis(null);
        setInspectedHistoryId(null);
      };
      img.onerror = () => {
        setAnalysisError('The selected file is not a valid readable image.');
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  };

  // Send captured frame securely to authenticated GOD-X backend Gemini Vision endpoint
  const analyzeFrame = useCallback(
    async (frameToAnalyze: CapturedFrameState, runMode: LiveCameraMode) => {
      if (profile.emergencyStop) {
        setAnalysisError('Emergency Stop is active. Release Emergency Stop before running AI analysis.');
        setContinuousRunning(false);
        return;
      }
      if (!firebaseUser) {
        setAnalysisError(
          'Sign in with Google to authenticate your request and analyze captured camera images with the backend Gemini Vision API.'
        );
        setContinuousRunning(false);
        return;
      }
      if (frameToAnalyze.byteLength > MAX_CAMERA_IMAGE_BYTES) {
        setAnalysisError('Captured frame exceeds the 4 MB limit.');
        return;
      }

      setAnalyzing(true);
      setAnalysisError(null);
      const effectiveQuestion = question.trim() || DEFAULT_CAMERA_QUESTION;

      try {
        const idToken = await firebaseUser.getIdToken();
        const res = await fetch('/api/visionbench/live-camera/analyze', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            imageBase64: frameToAnalyze.dataUrl,
            mimeType: frameToAnalyze.mimeType,
            question: effectiveQuestion,
            mode: runMode,
            requestBoundingBoxes,
            consentGranted: true,
          }),
        });

        const data = await res.json().catch(() => ({}));
        setSessionApiCalls((c) => c + 1);

        if (!res.ok) {
          const errMsg = data.error || `Vision analysis failed (HTTP ${res.status}).`;
          setAnalysisError(errMsg);
          const failedEntry: LiveCameraHistoryEntry = {
            id: `hist-fail-${Date.now().toString(36)}`,
            imageDataUrl: frameToAnalyze.dataUrl,
            imageMimeType: frameToAnalyze.mimeType,
            imageDimensions: { width: frameToAnalyze.width, height: frameToAnalyze.height },
            question: effectiveQuestion,
            modelName: backendStatus?.configuredModel ?? 'gemini-4-hydrogen',
            mode: runMode,
            timestamp: new Date().toISOString(),
            status: 'failed',
            errorMessage: errMsg,
            persistedLocally: false,
          };
          setHistory((prev) => [failedEntry, ...prev].slice(0, 25));
          if (res.status === 429 || res.status === 401 || res.status === 503) {
            setContinuousRunning(false);
          }
          return;
        }

        const analysis = data.analysis as LiveCameraAnalysisResult;
        setCurrentAnalysis(analysis);
        setInspectedHistoryId(analysis.analysisId);

        const entry: LiveCameraHistoryEntry = {
          id: analysis.analysisId,
          imageDataUrl: frameToAnalyze.dataUrl,
          imageMimeType: frameToAnalyze.mimeType,
          imageDimensions: { width: frameToAnalyze.width, height: frameToAnalyze.height },
          question: analysis.question,
          modelName: analysis.modelName,
          mode: runMode,
          timestamp: analysis.timestamp,
          status: 'completed',
          result: analysis,
          persistedLocally: false,
        };
        setHistory((prev) => [entry, ...prev].slice(0, 25));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error communicating with backend.';
        setAnalysisError(msg);
        setContinuousRunning(false);
      } finally {
        setAnalyzing(false);
      }
    },
    [backendStatus?.configuredModel, firebaseUser, profile.emergencyStop, question, requestBoundingBoxes]
  );

  // Mode B: Controlled-interval Continuous Analysis loop (strictly opt-in, bounded by session cap)
  useEffect(() => {
    if (!continuousRunning) {
      setContinuousCountdownSec(0);
      return;
    }
    if (cameraState !== 'active' || !continuousConsent || !firebaseUser) {
      setContinuousRunning(false);
      return;
    }
    if (sessionApiCalls >= MAX_CONTINUOUS_FRAMES_PER_SESSION) {
      setContinuousRunning(false);
      setAnalysisError(
        `Continuous analysis paused automatically after reaching the ${MAX_CONTINUOUS_FRAMES_PER_SESSION}-frame session safety cap.`
      );
      return;
    }

    let remaining = continuousIntervalSec;
    setContinuousCountdownSec(remaining);

    const timer = window.setInterval(() => {
      if (continuousInFlightRef.current) return;
      remaining -= 1;
      if (remaining > 0) {
        setContinuousCountdownSec(remaining);
        return;
      }

      remaining = continuousIntervalSec;
      setContinuousCountdownSec(remaining);
      const frame = captureFrameFromVideo();
      if (!frame) return;

      setCapturedFrame(frame);
      continuousInFlightRef.current = true;
      void analyzeFrame(frame, 'continuous').finally(() => {
        continuousInFlightRef.current = false;
      });
    }, 1000);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    analyzeFrame,
    cameraState,
    captureFrameFromVideo,
    continuousConsent,
    continuousIntervalSec,
    continuousRunning,
    firebaseUser,
    sessionApiCalls,
  ]);

  // History management (explicit save consent + delete / purge image controls)
  const handleTogglePersistEntry = (entryId: string) => {
    setHistory((prev) => {
      const next = prev.map((e) =>
        e.id === entryId ? { ...e, persistedLocally: !e.persistedLocally } : e
      );
      persistUserSavedLocalHistory(next);
      return next;
    });
  };

  const handlePurgeEntryImage = (entryId: string) => {
    setHistory((prev) => {
      const next = prev.map((e) => (e.id === entryId ? { ...e, imageDataUrl: null } : e));
      persistUserSavedLocalHistory(next);
      return next;
    });
    if (inspectedHistoryId === entryId) {
      setCapturedFrame(null);
    }
  };

  const handleDeleteEntry = (entryId: string) => {
    setHistory((prev) => {
      const next = prev.filter((e) => e.id !== entryId);
      persistUserSavedLocalHistory(next);
      return next;
    });
    if (inspectedHistoryId === entryId) {
      setInspectedHistoryId(null);
      setCurrentAnalysis(null);
    }
  };

  const handleClearAllHistory = () => {
    setHistory([]);
    setInspectedHistoryId(null);
    setCurrentAnalysis(null);
    setCapturedFrame(null);
    try {
      window.localStorage.removeItem(LOCAL_HISTORY_STORAGE_KEY);
    } catch {
      // Ignore
    }
  };

  const handleInspectHistoryEntry = (entry: LiveCameraHistoryEntry) => {
    setInspectedHistoryId(entry.id);
    if (entry.result) {
      setCurrentAnalysis(entry.result);
    } else {
      setCurrentAnalysis(null);
    }
    if (entry.imageDataUrl) {
      setCapturedFrame({
        dataUrl: entry.imageDataUrl,
        mimeType: entry.imageMimeType,
        width: entry.imageDimensions?.width ?? 1280,
        height: entry.imageDimensions?.height ?? 720,
        byteLength: estimateDataUrlBytes(entry.imageDataUrl),
        source: 'camera',
        capturedAt: entry.timestamp,
      });
    }
  };

  const groundedBoxObjects = useMemo(
    () => (currentAnalysis?.objects ?? []).filter((o) => o.box2d !== null),
    [currentAnalysis]
  );

  const modelNameDisplay = backendStatus?.configuredModel ?? 'gemini-4-hydrogen';

  return (
    <div className="space-y-6">
      {/* Live Camera Mode Bar & Status Strip */}
      <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono">
            <span className="text-cyan-400 font-semibold">LIVE CAMERA VISION AI</span>
            <span aria-hidden="true" className="hidden sm:inline text-slate-600">·</span>
            <span className="text-slate-300">
              Model:{' '}
              <strong className="text-white">{modelNameDisplay}</strong>
            </span>
            <span aria-hidden="true" className="hidden sm:inline text-slate-600">·</span>
            <span
              className={
                backendStatus?.geminiConfigured ? 'text-emerald-400' : 'text-amber-300'
              }
            >
              {backendStatus
                ? backendStatus.geminiConfigured
                  ? 'Backend Gemini Ready'
                  : 'GEMINI_API_KEY Unset'
                : 'Checking backend...'}
            </span>
            <span aria-hidden="true" className="hidden sm:inline text-slate-600">·</span>
            <span className="text-slate-400 tabular-nums">
              API Calls: {sessionApiCalls}
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Real camera frames are analyzed server-side via Gemini multimodal vision only after your explicit capture or interval consent. Images are never stored on the server.
          </p>
        </div>

        {/* Mode Switcher: Capture & Analyze (Default) vs Continuous Analysis */}
        <div
          role="group"
          aria-label="Live camera analysis mode"
          className="inline-flex rounded-lg border border-white/[0.1] bg-[#090b10] p-1 self-start lg:self-auto shrink-0"
        >
          <button
            type="button"
            onClick={() => {
              setContinuousRunning(false);
              setMode('capture');
            }}
            className={`min-h-[38px] px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'capture'
                ? 'bg-cyan-500 text-slate-950'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            A. Capture &amp; Analyze
          </button>
          <button
            type="button"
            onClick={() => setMode('continuous')}
            className={`min-h-[38px] px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'continuous'
                ? 'bg-cyan-500 text-slate-950'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            B. Continuous Interval
          </button>
        </div>
      </div>

      {/* Authentication Notice when in Preview Mode */}
      {!firebaseUser && (
        <div className="rounded-xl border border-blue-500/30 bg-blue-950/25 px-4 py-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs sm:text-sm text-slate-200">
            <Lock className="w-4 h-4 text-blue-400 mt-0.5 shrink-0" />
            <div>
              <span className="font-semibold text-white">Sign-in required for backend Gemini Vision analysis.</span>{' '}
              <span className="text-slate-300">
                You can test local camera preview and photo capture now; sign in with Google to send captured frames securely through GOD-X authenticated Gemini routes.
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={signInWithGoogle}
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
          >
            <LogIn className="w-3.5 h-3.5" />
            <span>Sign in with Google</span>
          </button>
        </div>
      )}

      {/* Main Split Workspace: Left Camera / Captured Frame, Right Question & Live Gemini Output */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* LEFT COLUMN: Camera Viewport, Controls, Captured Image Inspection */}
        <div className="lg:col-span-7 space-y-4">
          <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden">
            {/* Viewport Header */}
            <div className="px-4 py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Video className="w-4 h-4 text-cyan-400 shrink-0" />
                <span className="text-sm font-semibold text-white truncate">
                  {capturedFrame
                    ? `Captured Image Inspection (${capturedFrame.width}×${capturedFrame.height})`
                    : cameraState === 'active'
                      ? `Live Camera Preview · ${facingMode === 'environment' ? 'Rear' : 'Front'}`
                      : 'Camera Viewport (Inactive)'}
                </span>
              </div>
              <span className="text-[11px] font-mono text-slate-400">
                {cameraState === 'active'
                  ? activeTrackLabel || 'Camera streaming'
                  : cameraState === 'starting'
                    ? 'Requesting permission...'
                    : cameraState === 'error'
                      ? 'Camera unavailable'
                      : 'Permission requested on Start'}
              </span>
            </div>

            {/* Video / Captured Still Frame Surface */}
            <div className="bg-[#090b10] p-3">
              <div className="relative w-full aspect-video rounded-lg border border-white/[0.08] bg-[#05070b] overflow-hidden flex items-center justify-center">
                {/* Live HTML5 Video Element (playsInline + muted required for Mobile Safari / iPhone) */}
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  autoPlay
                  className={`w-full h-full object-contain ${
                    cameraState === 'active' && !capturedFrame ? 'block' : 'hidden'
                  }`}
                />

                {/* Captured Still Image + Optional Model-Grounded Bounding Boxes ONLY */}
                {capturedFrame && (
                  <div className="relative w-full h-full flex items-center justify-center">
                    <img
                      src={capturedFrame.dataUrl}
                      alt="Captured camera frame for Gemini Vision inspection"
                      className="max-w-full max-h-full object-contain block"
                    />
                    {showGroundedBoxes && groundedBoxObjects.length > 0 && (
                      <svg
                        viewBox="0 0 1000 1000"
                        preserveAspectRatio="none"
                        className="absolute inset-0 w-full h-full pointer-events-none"
                        aria-label="Model-grounded bounding boxes"
                      >
                        {groundedBoxObjects.map((obj, idx) => {
                          const b = obj.box2d!;
                          return (
                            <g key={`${obj.label}-${idx}`}>
                              <rect
                                x={b.xmin}
                                y={b.ymin}
                                width={b.xmax - b.xmin}
                                height={b.ymax - b.ymin}
                                fill="rgba(56, 189, 248, 0.08)"
                                stroke="#22d3ee"
                                strokeWidth={3}
                              />
                              <rect
                                x={b.xmin}
                                y={Math.max(0, b.ymin - 28)}
                                width={Math.min(1000 - b.xmin, Math.max(110, obj.label.length * 14))}
                                height={26}
                                fill="#090b10"
                                fillOpacity={0.85}
                              />
                              <text
                                x={b.xmin + 6}
                                y={Math.max(18, b.ymin - 9)}
                                fill="#67e8f9"
                                fontSize="20"
                                fontFamily="monospace"
                              >
                                {obj.label}
                              </text>
                            </g>
                          );
                        })}
                      </svg>
                    )}
                  </div>
                )}

                {/* Honest Idle State */}
                {!capturedFrame && cameraState === 'idle' && (
                  <div className="p-6 text-center max-w-md space-y-3">
                    <Camera className="w-8 h-8 text-slate-500 mx-auto" />
                    <p className="text-sm font-medium text-slate-200">
                      Camera is off until you start it
                    </p>
                    <p className="text-xs text-slate-400 leading-relaxed">
                      Start your live camera with explicit browser permission, or upload/take a real
                      photo on iPhone or desktop.
                    </p>
                    <div className="pt-1 flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => startCamera(facingMode)}
                        className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs sm:text-sm font-semibold transition-colors cursor-pointer"
                      >
                        <Camera className="w-4 h-4 shrink-0" />
                        <span>Start Camera</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="inline-flex items-center justify-center gap-2 min-h-[42px] px-3.5 rounded-lg bg-[#121722] hover:bg-[#192030] border border-white/[0.12] text-slate-200 text-xs sm:text-sm font-medium transition-colors cursor-pointer"
                      >
                        <Upload className="w-4 h-4 shrink-0" />
                        <span>Upload / Take Photo</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Starting State */}
                {!capturedFrame && cameraState === 'starting' && (
                  <div className="p-6 text-center space-y-2">
                    <Loader2 className="w-7 h-7 text-cyan-400 animate-spin mx-auto" />
                    <p className="text-sm text-slate-300">Requesting browser camera permission...</p>
                  </div>
                )}

                {/* Honest Error State (Permission Denied / No Camera / Busy / Insecure Context) */}
                {!capturedFrame && cameraState === 'error' && cameraError && (
                  <div className="p-6 text-center max-w-md space-y-2.5">
                    <CameraOff className="w-8 h-8 text-rose-400 mx-auto" />
                    <p className="text-sm font-semibold text-rose-300">{cameraError.title}</p>
                    <p className="text-xs text-slate-300 leading-relaxed">{cameraError.message}</p>
                    <p className="text-xs text-slate-400 leading-relaxed">
                      {cameraError.recoveryHint}
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Primary Camera Control Bar (>=44px mobile touch targets) */}
            <div className="px-4 py-3.5 border-t border-white/[0.08] flex flex-wrap items-center gap-2.5">
              {cameraState !== 'active' ? (
                <button
                  type="button"
                  onClick={() => startCamera(facingMode)}
                  disabled={cameraState === 'starting'}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                >
                  <Camera className="w-4 h-4 shrink-0" />
                  <span>{cameraState === 'starting' ? 'Starting...' : 'Start Camera'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={stopCamera}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-lg bg-rose-600/90 hover:bg-rose-500 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <CameraOff className="w-4 h-4 shrink-0" />
                  <span>Stop Camera</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleSwitchCamera}
                disabled={cameraState === 'starting'}
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-3.5 rounded-lg bg-[#121722] hover:bg-[#192030] border border-white/[0.12] text-slate-200 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <SwitchCamera className="w-4 h-4 text-cyan-400 shrink-0" />
                <span>{facingMode === 'environment' ? 'Rear Camera' : 'Front Camera'}</span>
              </button>

              {cameraState === 'active' && !capturedFrame && mode === 'capture' && (
                <button
                  type="button"
                  onClick={handleCaptureClick}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Camera className="w-4 h-4 shrink-0" />
                  <span>Capture Image</span>
                </button>
              )}

              {capturedFrame && (
                <>
                  <button
                    type="button"
                    onClick={() => analyzeFrame(capturedFrame, 'capture')}
                    disabled={analyzing || !firebaseUser}
                    className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {analyzing ? (
                      <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    ) : (
                      <Sparkles className="w-4 h-4 shrink-0" />
                    )}
                    <span>{analyzing ? 'Analyzing...' : 'Analyze Image'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleRetake}
                    disabled={analyzing}
                    className="inline-flex items-center justify-center gap-2 min-h-[44px] px-3.5 rounded-lg bg-[#121722] hover:bg-[#192030] border border-white/[0.12] text-slate-200 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <RotateCcw className="w-4 h-4 shrink-0" />
                    <span>Retake Image</span>
                  </button>
                </>
              )}

              {/* Explicit Real Photo Capture / Upload Fallback */}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                capture="environment"
                onChange={handleFileSelected}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-3.5 rounded-lg bg-[#121722] hover:bg-[#192030] border border-white/[0.12] text-slate-300 hover:text-white text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ml-auto"
              >
                <Upload className="w-4 h-4 shrink-0" />
                <span>Upload / Take Photo</span>
              </button>
            </div>

            {/* Grounded Box Overlay Indicator (Only when real model returned grounded coordinates) */}
            {capturedFrame && currentAnalysis && (
              <div className="px-4 py-2.5 bg-[#0b0e15] border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-mono text-slate-400">
                  {groundedBoxObjects.length > 0
                    ? `${groundedBoxObjects.length} model-grounded bounding box(es) returned by ${currentAnalysis.modelName}`
                    : 'No grounded bounding boxes returned for this frame (boxes are never fabricated).'}
                </span>
                {groundedBoxObjects.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowGroundedBoxes((v) => !v)}
                    className="inline-flex items-center gap-1.5 text-cyan-400 hover:text-cyan-300 font-medium cursor-pointer"
                  >
                    <Layers className="w-3.5 h-3.5" />
                    <span>{showGroundedBoxes ? 'Hide Boxes' : 'Show Boxes'}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Mode B: Controlled Continuous Analysis Controls (Strict Opt-In) */}
          {mode === 'continuous' && (
            <div className="rounded-xl border border-amber-500/25 bg-[#0f131c] p-4 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    Controlled Continuous Frame Analysis (Opt-In)
                  </h3>
                  <p className="text-xs text-slate-400">
                    Processes single frames at a bounded interval to respect API rate limits (max {MAX_CONTINUOUS_FRAMES_PER_SESSION} frames/session). Off by default.
                  </p>
                </div>
                <span className="text-xs font-mono text-cyan-300 tabular-nums">
                  {continuousRunning
                    ? analyzing
                      ? 'Analyzing frame...'
                      : `Next capture in ${continuousCountdownSec}s`
                    : 'Paused'}
                </span>
              </div>

              <label className="flex items-start gap-2.5 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={continuousConsent}
                  onChange={(e) => {
                    setContinuousConsent(e.target.checked);
                    if (!e.target.checked) setContinuousRunning(false);
                  }}
                  className="mt-0.5 rounded border-white/20 bg-[#090b10]"
                />
                <span>
                  I explicitly consent to capture and send one camera frame every{' '}
                  <strong>{continuousIntervalSec} seconds</strong> to the backend Gemini Vision API
                  while Continuous Mode is active.
                </span>
              </label>

              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-xs text-slate-400">
                  <span>Interval</span>
                  <select
                    value={continuousIntervalSec}
                    onChange={(e) => setContinuousIntervalSec(Number(e.target.value))}
                    disabled={continuousRunning}
                    className="min-h-[38px] rounded-lg border border-white/[0.1] bg-[#090b10] px-2.5 font-mono text-white"
                  >
                    {CONTINUOUS_INTERVAL_OPTIONS_SEC.map((sec) => (
                      <option key={sec} value={sec}>
                        Every {sec}s
                      </option>
                    ))}
                  </select>
                </label>

                {!continuousRunning ? (
                  <button
                    type="button"
                    onClick={() => {
                      setAnalysisError(null);
                      setCapturedFrame(null);
                      setContinuousRunning(true);
                    }}
                    disabled={
                      !continuousConsent ||
                      cameraState !== 'active' ||
                      !firebaseUser ||
                      sessionApiCalls >= MAX_CONTINUOUS_FRAMES_PER_SESSION
                    }
                    className="inline-flex items-center gap-1.5 min-h-[40px] px-4 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs font-semibold cursor-pointer disabled:opacity-50"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Start Continuous Analysis</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setContinuousRunning(false)}
                    className="inline-flex items-center gap-1.5 min-h-[40px] px-4 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold cursor-pointer"
                  >
                    <Pause className="w-3.5 h-3.5" />
                    <span>Pause Continuous</span>
                  </button>
                )}

                <span className="text-xs font-mono text-slate-400 tabular-nums ml-auto">
                  Session quota: {sessionApiCalls} / {MAX_CONTINUOUS_FRAMES_PER_SESSION} calls
                </span>
              </div>
            </div>
          )}

          {/* Custom User Question & Quick Prompts */}
          <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="live-camera-question" className="text-sm font-semibold text-white">
                Ask Gemini Vision About This Image
              </label>
              <label className="inline-flex items-center gap-2 text-xs text-slate-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={requestBoundingBoxes}
                  onChange={(e) => setRequestBoundingBoxes(e.target.checked)}
                  className="rounded border-white/20 bg-[#090b10]"
                />
                <span>Request grounded bounding boxes</span>
              </label>
            </div>

            <textarea
              id="live-camera-question"
              rows={2}
              maxLength={MAX_CAMERA_QUESTION_LENGTH}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask anything about the captured image (e.g., What obstacles are visible in front of the robot?)"
              className="w-full rounded-lg border border-white/[0.1] bg-[#090b10] px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
            />

            <div className="flex flex-wrap gap-1.5">
              {LIVE_CAMERA_QUICK_PROMPTS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setQuestion(preset)}
                  className="px-2.5 py-1.5 rounded-lg border border-white/[0.08] bg-[#090b10] hover:border-cyan-400/40 text-xs text-slate-300 hover:text-white transition-colors cursor-pointer"
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: Live Gemini Vision Analysis Results */}
        <div className="lg:col-span-5 space-y-4">
          {analysisError && (
            <div
              role="alert"
              className="rounded-xl border border-red-500/30 bg-red-950/30 p-4 text-xs sm:text-sm text-red-200 flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 text-red-400 mt-0.5 shrink-0" />
              <span>{analysisError}</span>
            </div>
          )}

          <div className="rounded-xl border border-white/[0.08] bg-[#0f131c] p-5 space-y-4">
            <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] pb-3">
              <div>
                <h2 className="text-base font-semibold text-white">Gemini Vision Analysis</h2>
                <p className="text-[11px] font-mono text-slate-400">
                  {currentAnalysis
                    ? `${currentAnalysis.modelName} · ${currentAnalysis.latencyMs}ms · ${currentAnalysis.environmentType}`
                    : 'Actual model response — zero fabricated detections'}
                </p>
              </div>
              {analyzing && <Loader2 className="w-4 h-4 text-cyan-400 animate-spin shrink-0" />}
            </div>

            {!currentAnalysis ? (
              <div className="py-8 text-center space-y-2 text-xs text-slate-400">
                <Eye className="w-7 h-7 text-slate-600 mx-auto" />
                <p className="text-slate-300 font-medium">No live analysis yet</p>
                <p className="max-w-xs mx-auto leading-relaxed">
                  Capture a frame from your camera (or upload a real photo), enter a question, and
                  click <strong className="text-emerald-400">Analyze Image</strong> to inspect the
                  real Gemini multimodal output here.
                </p>
              </div>
            ) : (
              <div className="space-y-4 text-xs">
                {/* Direct Answer */}
                <div className="rounded-lg border border-cyan-500/25 bg-[#090b10] p-3.5 space-y-1">
                  <span className="block text-[10px] font-mono uppercase tracking-wider text-cyan-400">
                    Answer to: {currentAnalysis.question}
                  </span>
                  <p className="text-sm text-white leading-relaxed">{currentAnalysis.answer}</p>
                </div>

                {/* Scene Description */}
                <div className="space-y-1">
                  <h3 className="text-xs font-semibold text-slate-300">Scene Description</h3>
                  <p className="text-slate-300 leading-relaxed">{currentAnalysis.sceneDescription}</p>
                </div>

                {/* Identified Objects & Counts */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-slate-300">
                      Identified Objects ({currentAnalysis.objects.length} types
                      {currentAnalysis.totalVisibleObjectCount !== null
                        ? ` · ${currentAnalysis.totalVisibleObjectCount} total`
                        : ''}
                      )
                    </h3>
                  </div>
                  {currentAnalysis.objects.length === 0 ? (
                    <p className="text-slate-500 font-mono">No discrete objects listed.</p>
                  ) : (
                    <div className="rounded-lg border border-white/[0.06] overflow-hidden">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-[#0b0e15] text-slate-400">
                          <tr>
                            <th className="px-3 py-2 font-medium">Object</th>
                            <th className="px-3 py-2 font-medium">Qty</th>
                            <th className="px-3 py-2 font-medium">Position</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.05]">
                          {currentAnalysis.objects.map((o, idx) => (
                            <tr key={`${o.label}-${idx}`}>
                              <td className="px-3 py-2 text-white font-medium">{o.label}</td>
                              <td className="px-3 py-2 font-mono text-cyan-300 tabular-nums">
                                {o.count}
                              </td>
                              <td className="px-3 py-2 text-slate-400">
                                {o.positionDescription || '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Spatial Relationships */}
                {currentAnalysis.spatialRelationships.length > 0 && (
                  <div className="space-y-1">
                    <h3 className="text-xs font-semibold text-slate-300">Spatial Relationships</h3>
                    <ul className="space-y-1 text-slate-300 list-disc pl-4">
                      {currentAnalysis.spatialRelationships.map((rel, i) => (
                        <li key={i}>{rel}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Obstacles, Safety Hazards, Robots & Machinery */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                  <div className="rounded-lg border border-white/[0.06] bg-[#090b10] p-2.5 space-y-1">
                    <span className="block text-[10px] font-mono text-amber-300">OBSTACLES</span>
                    {currentAnalysis.obstacles.length > 0 ? (
                      <ul className="space-y-0.5 text-slate-200">
                        {currentAnalysis.obstacles.map((x, i) => (
                          <li key={i}>• {x}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="text-slate-500">None observed</span>
                    )}
                  </div>

                  <div className="rounded-lg border border-white/[0.06] bg-[#090b10] p-2.5 space-y-1">
                    <span className="block text-[10px] font-mono text-rose-300">SAFETY HAZARDS</span>
                    {currentAnalysis.safetyHazards.length > 0 ? (
                      <ul className="space-y-0.5 text-slate-200">
                        {currentAnalysis.safetyHazards.map((x, i) => (
                          <li key={i}>• {x}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="text-slate-500">None observed</span>
                    )}
                  </div>

                  <div className="rounded-lg border border-white/[0.06] bg-[#090b10] p-2.5 space-y-1">
                    <span className="block text-[10px] font-mono text-cyan-300">
                      ROBOTS / MACHINERY
                    </span>
                    {currentAnalysis.robotsAndMachinery.length > 0 ? (
                      <ul className="space-y-0.5 text-slate-200">
                        {currentAnalysis.robotsAndMachinery.map((x, i) => (
                          <li key={i}>• {x}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="text-slate-500">None observed</span>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Vision Experiment History (Session-scoped by default, explicit save & delete controls) */}
      <section
        aria-label="Live camera vision experiment history"
        className="rounded-xl border border-white/[0.08] bg-[#0f131c] overflow-hidden"
      >
        <div className="px-4 py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-white">
              Live Vision Experiment History ({history.length})
            </h2>
            <p className="text-xs text-slate-400">
              Kept in browser memory only unless you explicitly save an item locally. Strictly separate from Synthetic Visual Task Factory ground truth.
            </p>
          </div>
          {history.length > 0 && (
            <button
              type="button"
              onClick={handleClearAllHistory}
              className="inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-lg border border-rose-500/30 bg-rose-950/20 hover:bg-rose-950/40 text-xs font-medium text-rose-300 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Clear All History &amp; Images</span>
            </button>
          )}
        </div>

        {history.length === 0 ? (
          <div className="p-5 text-xs text-slate-400">
            No live camera analyses recorded in this session yet.
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {history.map((entry) => (
              <div
                key={entry.id}
                className="p-4 flex flex-col sm:flex-row sm:items-start gap-4 hover:bg-white/[0.02]"
              >
                {/* Thumbnail or Purged Placeholder */}
                <div className="w-full sm:w-32 h-24 rounded-lg border border-white/[0.08] bg-[#090b10] overflow-hidden shrink-0 flex items-center justify-center">
                  {entry.imageDataUrl ? (
                    <img
                      src={entry.imageDataUrl}
                      alt={`Captured frame for ${entry.question}`}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="text-center text-[11px] font-mono text-slate-500 px-2">
                      <ImageOff className="w-4 h-4 mx-auto mb-1" />
                      Image purged
                    </div>
                  )}
                </div>

                {/* Details */}
                <div className="flex-1 min-w-0 space-y-1.5 text-xs">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px]">
                    {entry.status === 'completed' ? (
                      <span className="inline-flex items-center gap-1 text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        COMPLETED
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-rose-400">
                        <XCircle className="w-3.5 h-3.5" />
                        FAILED
                      </span>
                    )}
                    <span className="text-slate-400">{entry.modelName}</span>
                    <span className="text-slate-500">·</span>
                    <span className="inline-flex items-center gap-1 text-slate-400">
                      <Clock className="w-3 h-3" />
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </span>
                    <span className="text-slate-500">·</span>
                    <span className="text-slate-400 uppercase">{entry.mode}</span>
                    {entry.persistedLocally && (
                      <span className="text-cyan-400">· SAVED LOCALLY</span>
                    )}
                  </div>

                  <p className="text-sm font-medium text-white">{entry.question}</p>
                  <p className="text-slate-300 leading-relaxed line-clamp-2">
                    {entry.status === 'completed'
                      ? entry.result?.answer
                      : entry.errorMessage || 'Analysis failed.'}
                  </p>
                </div>

                {/* Per-Item Consent & Delete Controls */}
                <div className="flex flex-wrap sm:flex-col gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleInspectHistoryEntry(entry)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-white/[0.1] bg-[#090b10] hover:border-cyan-400/50 text-xs text-slate-200 cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5 text-cyan-400" />
                    <span>Inspect</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleTogglePersistEntry(entry.id)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer ${
                      entry.persistedLocally
                        ? 'border-cyan-400/40 bg-cyan-950/30 text-cyan-300'
                        : 'border-white/[0.1] bg-[#090b10] text-slate-300 hover:text-white'
                    }`}
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>{entry.persistedLocally ? 'Unsave Local' : 'Save Locally'}</span>
                  </button>

                  {entry.imageDataUrl && (
                    <button
                      type="button"
                      onClick={() => handlePurgeEntryImage(entry.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-white/[0.1] bg-[#090b10] hover:border-amber-400/40 text-xs text-slate-300 hover:text-amber-200 cursor-pointer"
                    >
                      <ImageOff className="w-3.5 h-3.5" />
                      <span>Purge Image</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => handleDeleteEntry(entry.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-500/25 bg-[#090b10] hover:bg-rose-950/30 text-xs text-rose-300 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Honest Isolation Note */}
      <div className="flex items-start gap-2 text-[11px] font-mono text-slate-500">
        <ShieldAlert className="w-3.5 h-3.5 text-slate-500 mt-0.5 shrink-0" />
        <span>
          Live Camera Vision AI analyzes real photographs via authenticated backend Gemini calls and
          is isolated from the Synthetic Visual Task Factory ground-truth oracle.
        </span>
      </div>
    </div>
  );
};
