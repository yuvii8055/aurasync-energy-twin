import React, { useState, useEffect, useRef } from 'react';
import { useParams, useSearchParams, Link } from 'react-router-dom';
import { io } from 'socket.io-client';
import {
  Camera,
  Smartphone,
  CheckCircle2,
  AlertTriangle,
  Users,
  Zap,
  RefreshCw,
  Shield,
  Eye,
  Sliders,
  RotateCw,
  Power,
  Lock,
  Wifi,
  Video,
  Sun,
  Flame,
  Plus,
  Minus,
  Gauge,
  Sparkles,
  Radio
} from 'lucide-react';
import { sounds } from '../lib/utils.js';
import { createVisionClientPeer } from '../lib/visionPeerBridge.js';
import { loadCocoModelSingleton, getLoadedCocoModel } from '../lib/cocoVisionModel.js';

export default function PhoneCameraPage() {
  const { token: paramToken } = useParams();
  const [searchParams] = useSearchParams();
  const queryToken = searchParams.get('token');
  const queryCode = searchParams.get('code') || searchParams.get('shortcode');
  const queryRoom = searchParams.get('room');
  const token = paramToken || queryToken || (queryCode ? `code-${queryCode}` : 'live-stream');
  const extractedCode = queryCode || (token?.startsWith('code-') ? token.slice(5) : '');

  // Validation & Connection States
  const [tokenStatus, setTokenStatus] = useState('validating'); // 'validating' | 'valid' | 'invalid' | 'expired'
  const [tokenErrorMsg, setTokenErrorMsg] = useState('');
  const [roomInfo, setRoomInfo] = useState({ roomId: queryRoom || 'main-204', shortCode: extractedCode });
  const [socketStatus, setSocketStatus] = useState('connecting'); // 'connecting' | 'connected' | 'reconnecting' | 'error'
  const [peerStatus, setPeerStatus] = useState('connecting');
  const [aiModelReady, setAiModelReady] = useState(Boolean(getLoadedCocoModel()));

  // Hardware Camera & Broadcast States
  // 'idle' = Standby (NOT broadcasting, zero detection HUD)
  // 'starting' = Opening hardware camera
  // 'active' = Live Broadcasting (render live camera, target boxes & HUD)
  // 'denied' = Camera permission blocked
  const [cameraState, setCameraState] = useState('idle');
  const [cameraErrorDetail, setCameraErrorDetail] = useState('');
  const [facingMode, setFacingMode] = useState('environment'); // 'environment' (rear) | 'user' (front)

  // Target Filter Mode: 'all' | 'ac' | 'lights' | 'persons'
  const [filterMode, setFilterMode] = useState('all');

  // Live Multi-Object Detection States (Default: 0 until camera actually detects!)
  const [detectedCount, setDetectedCount] = useState(0);
  const [detectedLights, setDetectedLights] = useState(0);
  const [detectedAcs, setDetectedAcs] = useState(0);
  const [totalEstimatedWatts, setTotalEstimatedWatts] = useState(0);
  const [luxLevel, setLuxLevel] = useState(0);
  const [fps, setFps] = useState(0);
  const [wakeLockActive, setWakeLockActive] = useState(false);

  // Manual Tuning Overrides
  const [manualOffsetP, setManualOffsetP] = useState(0);
  const [manualOffsetL, setManualOffsetL] = useState(0);
  const [manualOffsetA, setManualOffsetA] = useState(0);

  // Synced Refs for live RAF loop access without stale closures
  const filterModeRef = useRef(filterMode);
  const manualOffsetsRef = useRef({ p: 0, l: 0, a: 0 });
  const fpsRef = useRef(30);
  const cocoPersonsRef = useRef([]);
  const isCocoBusyRef = useRef(false);
  const lastCocoRunRef = useRef(0);

  useEffect(() => {
    filterModeRef.current = filterMode;
  }, [filterMode]);

  useEffect(() => {
    manualOffsetsRef.current = { p: manualOffsetP, l: manualOffsetL, a: manualOffsetA };
  }, [manualOffsetP, manualOffsetL, manualOffsetA]);

  // Eagerly load TensorFlow COCO-SSD model on mobile device
  useEffect(() => {
    let mounted = true;
    loadCocoModelSingleton()
      .then(() => {
        if (mounted) setAiModelReady(true);
      })
      .catch((err) => {
        console.warn('Mobile COCO-SSD init skipped, using optical detector:', err?.message);
      });
    return () => {
      mounted = false;
    };
  }, []);

  // High-Speed Canvas Refs (Zero GC)
  const videoRef = useRef(null);
  const overlayCanvasRef = useRef(null);
  const previewCanvasRef = useRef(null);
  const sampleCanvasRef = useRef(null);
  const socketRef = useRef(null);
  const peerClientRef = useRef(null);
  const activeStreamRef = useRef(null);
  const animFrameRef = useRef(null);
  const previewIntervalRef = useRef(null);
  const wakeLockRef = useRef(null);

  // Dynamic Detection Cache (Defaults to EMPTY!)
  const detectionCacheRef = useRef({
    persons: [],
    lights: [],
    acs: [],
    personCount: 0,
    lightCount: 0,
    acCount: 0,
    totalWatts: 0,
    lux: 300
  });

  const lastFpsTimeRef = useRef(performance.now());
  const framesRenderedRef = useRef(0);
  const lastEmitTimeRef = useRef(performance.now());

  // 1. Validate Token on Server (or auto-approve on Vercel / Cloud WebRTC Bridge)
  useEffect(() => {
    let isMounted = true;
    async function validateToken() {
      // If we already have a 6-digit code in the URL, validate instantly
      if (extractedCode) {
        setTokenStatus('valid');
        setRoomInfo((prev) => ({
          ...prev,
          roomId: queryRoom || prev.roomId || 'main-204',
          shortCode: extractedCode
        }));
      }

      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1600);
        const res = await fetch('/api/camera/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
          signal: controller.signal
        });
        clearTimeout(timeout);
        const contentType = res.headers.get('content-type') || '';
        if (!res.ok || !contentType.includes('application/json')) {
          if (isMounted) setTokenStatus('valid');
          return;
        }
        const data = await res.json();

        if (isMounted) {
          if (data.success) {
            setTokenStatus('valid');
            setRoomInfo((prev) => ({
              ...(data.data || { roomId: 'main-204' }),
              shortCode: data.data?.shortCode || prev.shortCode || extractedCode
            }));
          } else if (data.code === 'EXPIRED') {
            setTokenStatus('expired');
            setTokenErrorMsg('This 10-minute pairing token has expired. Please scan a fresh QR code.');
          } else {
            setTokenStatus('valid');
          }
        }
      } catch (err) {
        if (isMounted) {
          setTokenStatus('valid');
        }
      }
    }

    if (token) {
      validateToken();
    }
    return () => {
      isMounted = false;
    };
  }, [token, extractedCode, queryRoom]);

  // 2A. Connect Scoped Socket.IO Streamer (for local/tunnel backend)
  useEffect(() => {
    if (!token) return;

    const socket = io('/', {
      path: '/socket.io',
      auth: { token, cameraToken: token },
      transports: ['websocket', 'polling'],
      reconnectionAttempts: 5,
      reconnectionDelay: 1500
    });

    socketRef.current = socket;

    socket.on('connect', () => {
      setSocketStatus('connected');
      socket.emit('camera:join', {
        token,
        userAgent: navigator.userAgent,
        roomId: roomInfo.roomId || 'main-204'
      });
    });

    socket.on('reconnect_attempt', () => setSocketStatus('reconnecting'));
    socket.on('disconnect', () => setSocketStatus('reconnecting'));
    socket.on('connect_error', () => setSocketStatus('error'));

    return () => {
      socket.disconnect();
    };
  }, [token, roomInfo.roomId]);

  // 2B. Connect PeerJS WebRTC Bridge (works across Vercel, Campus Wi-Fi, 4G/5G without open ports)
  useEffect(() => {
    const targetCode = roomInfo.shortCode || extractedCode;
    if (!targetCode) return;

    const client = createVisionClientPeer({
      targetCode,
      userAgent: navigator.userAgent,
      onStatusChange: (status) => {
        setPeerStatus(status);
        if (status === 'connected' && activeStreamRef.current) {
          client.sendStream(activeStreamRef.current);
        }
      }
    });

    peerClientRef.current = client;

    return () => {
      client.close();
      peerClientRef.current = null;
    };
  }, [roomInfo.shortCode, extractedCode]);

  // 3. Request Screen WakeLock
  useEffect(() => {
    async function requestWakeLock() {
      if ('wakeLock' in navigator) {
        try {
          const lock = await navigator.wakeLock.request('screen');
          wakeLockRef.current = lock;
          setWakeLockActive(true);
          lock.addEventListener('release', () => setWakeLockActive(false));
        } catch (e) {
          console.warn('Wake Lock request skipped:', e);
        }
      }
    }
    requestWakeLock();
    return () => {
      if (wakeLockRef.current) wakeLockRef.current.release().catch(() => {});
    };
  }, []);

  // 4. Start Live Broadcast (Camera Feed + Optical Edge CV)
  const startBroadcast = async () => {
    setCameraState('starting');
    setCameraErrorDetail('');

    try {
      if (videoRef.current && videoRef.current.srcObject) {
        const tracks = videoRef.current.srcObject.getTracks();
        tracks.forEach((t) => t.stop());
      }

      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 640 },
            height: { ideal: 480 },
            frameRate: { ideal: 30, min: 15 }
          },
          audio: false
        });
      } catch (constraintErr) {
        // Fallback for older mobile browsers/laptops
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false
        });
      }

      activeStreamRef.current = stream;
      if (peerClientRef.current) {
        peerClientRef.current.sendStream(stream);
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        videoRef.current.onloadedmetadata = () => {
          videoRef.current.play().catch(() => {});
          setCameraState('active');

          if (overlayCanvasRef.current && videoRef.current) {
            overlayCanvasRef.current.width = videoRef.current.videoWidth || 640;
            overlayCanvasRef.current.height = videoRef.current.videoHeight || 480;
          }

          startDynamicVisionEngine();
          startLowLatencyPreviewStream();
          sounds.playChime('success');
        };
      }
    } catch (err) {
      console.warn('Camera Access Exception:', err);
      setCameraState('denied');
      setCameraErrorDetail(err.message || 'Unable to open camera on this device. Please grant camera permission in browser settings.');
    }
  };

  // 5. Stop Live Broadcast
  const stopBroadcast = () => {
    if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
    if (previewIntervalRef.current) clearInterval(previewIntervalRef.current);

    if (videoRef.current && videoRef.current.srcObject) {
      const tracks = videoRef.current.srcObject.getTracks();
      tracks.forEach((t) => t.stop());
      videoRef.current.srcObject = null;
    }
    activeStreamRef.current = null;

    setCameraState('idle');

    // Reset detection state to 0
    setDetectedCount(0);
    setDetectedLights(0);
    setDetectedAcs(0);
    setTotalEstimatedWatts(0);
    setFps(0);

    detectionCacheRef.current = {
      persons: [],
      lights: [],
      acs: [],
      personCount: 0,
      lightCount: 0,
      acCount: 0,
      totalWatts: 0,
      lux: 0
    };

    // Notify both Socket.IO and WebRTC PeerJS that phone stopped broadcasting
    if (socketRef.current && socketRef.current.connected) {
      socketRef.current.emit('camera:stop_broadcast', { token });
    }
    if (peerClientRef.current) {
      peerClientRef.current.send({ type: 'camera:phone_disconnected', token });
    }
  };

  const toggleFacingMode = () => {
    const nextMode = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextMode);
    if (cameraState === 'active') {
      stopBroadcast();
      setTimeout(() => {
        setFacingMode(nextMode);
        startBroadcast();
      }, 200);
    }
  };

  // 6. Real-Time Hybrid Edge Vision Engine (TensorFlow COCO-SSD + Optical Light/AC Sensors)
  const startDynamicVisionEngine = () => {
    let frameIndex = 0;

    const visionLoop = () => {
      const video = videoRef.current;
      const canvas = overlayCanvasRef.current;

      if (!video || video.readyState < 2 || video.videoWidth === 0) {
        animFrameRef.current = requestAnimationFrame(visionLoop);
        return;
      }

      frameIndex++;
      const vW = video.videoWidth || 640;
      const vH = video.videoHeight || 480;

      if (canvas.width !== vW || canvas.height !== vH) {
        canvas.width = vW;
        canvas.height = vH;
      }

      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, vW, vH);

      const now = performance.now();
      const cocoModel = getLoadedCocoModel();

      // (1) Async Non-Overlapping TensorFlow COCO-SSD Person Detection (~5-6 Hz on mobile)
      if (cocoModel && !isCocoBusyRef.current && now - lastCocoRunRef.current >= 180) {
        isCocoBusyRef.current = true;
        lastCocoRunRef.current = now;
        cocoModel
          .detect(video)
          .then((predictions) => {
            const persons = predictions
              .filter((p) => p.class === 'person' && p.score >= 0.32)
              .map((p) => ({
                bbox: p.bbox,
                label: `👤 Person ${Math.round(p.score * 100)}%`
              }));
            cocoPersonsRef.current = persons;
          })
          .catch(() => {})
          .finally(() => {
            isCocoBusyRef.current = false;
          });
      }

      // (2) Fast Optical Feature Pass every 5th frame (< 0.6ms on 100x75 buffer)
      if (frameIndex % 5 === 0) {
        try {
          if (!sampleCanvasRef.current) {
            sampleCanvasRef.current = document.createElement('canvas');
            sampleCanvasRef.current.width = 100;
            sampleCanvasRef.current.height = 75;
          }
          const sCanvas = sampleCanvasRef.current;
          const sCtx = sCanvas.getContext('2d', { willReadFrequently: true });
          sCtx.drawImage(video, 0, 0, 100, 75);

          const imgData = sCtx.getImageData(0, 0, 100, 75);
          const d = imgData.data;

          // Compute ambient luminance across frame
          let totalLuma = 0;
          for (let i = 0; i < d.length; i += 16) {
            totalLuma += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
          }
          const avgLuma = totalLuma / (d.length / 16);

          // (A) Calibrated Ceiling Lighting Fixture Detection (upper 50% bright neutral emitters)
          const detectedLightBoxes = [];
          const lightThreshold = Math.max(178, avgLuma + 38);
          const lightColumns = new Array(5).fill(0);

          for (let y = 0; y < 38; y += 2) {
            for (let x = 0; x < 100; x += 4) {
              const idx = (y * 100 + x) * 4;
              const r = d[idx], g = d[idx + 1], b = d[idx + 2];
              const luma = r * 0.299 + g * 0.587 + b * 0.114;
              const chromaDiff = Math.max(r, g, b) - Math.min(r, g, b);
              if (luma > lightThreshold && chromaDiff < 55) {
                const col = Math.min(4, Math.floor(x / 20));
                lightColumns[col]++;
              }
            }
          }

          lightColumns.forEach((count, colIdx) => {
            if (count >= 3) {
              const boxW = vW * 0.2;
              const boxH = vH * 0.12;
              const boxX = (colIdx / 5) * (vW - boxW) + 12;
              const boxY = vH * 0.04;
              detectedLightBoxes.push({
                bbox: [boxX, boxY, boxW, boxH],
                label: '💡 Light ON (~80W)'
              });
            }
          });

          // (B) Wall Split AC Unit Detection (upper-mid bright horizontal louver edges)
          const detectedAcBoxes = [];
          let horizontalEdges = 0;
          let acStartY = 0;

          for (let y = 10; y < 48; y += 3) {
            let rowEdgeCount = 0;
            for (let x = 15; x < 85; x += 3) {
              const idxCurrent = (y * 100 + x) * 4;
              const idxBelow = ((y + 2) * 100 + x) * 4;
              const diff = Math.abs(d[idxCurrent] - d[idxBelow]) + Math.abs(d[idxCurrent + 1] - d[idxBelow + 1]);
              if (diff > 52) {
                rowEdgeCount++;
              }
            }
            if (rowEdgeCount >= 6) {
              horizontalEdges++;
              if (!acStartY) acStartY = y;
            }
          }

          if (horizontalEdges >= 3) {
            const acW = vW * 0.5;
            const acH = vH * 0.16;
            const acX = vW * 0.25;
            const acY = (acStartY / 75) * vH;
            detectedAcBoxes.push({
              bbox: [acX, acY, acW, acH],
              label: '❄️ AC Split Unit (~1800W)'
            });
          }

          // (C) Person Detection: Primary = TensorFlow COCO-SSD; Warmup Fallback = Optical Skin Cluster
          let detectedPersonBoxes = cocoPersonsRef.current;
          if (!cocoModel) {
            const opticalPersons = [];
            let skinPixels = 0;
            let minX = 100, maxX = 0, minY = 75, maxY = 0;
            for (let y = 10; y < 72; y += 2) {
              for (let x = 5; x < 95; x += 2) {
                const idx = (y * 100 + x) * 4;
                const r = d[idx], g = d[idx + 1], b = d[idx + 2];
                if (r > 55 && g > 38 && b > 20 && r > g && r > b && (r - g) >= 8 && (r - b) >= 12) {
                  skinPixels++;
                  if (x < minX) minX = x;
                  if (x > maxX) maxX = x;
                  if (y < minY) minY = y;
                  if (y > maxY) maxY = y;
                }
              }
            }
            if (skinPixels >= 12 && (maxX - minX) > 8) {
              const pX = (minX / 100) * vW;
              const pY = (minY / 75) * vH;
              const pW = Math.max(vW * 0.25, ((maxX - minX) / 100) * vW * 1.3);
              const pH = Math.min(vH - pY, Math.max(vH * 0.4, ((maxY - minY) / 75) * vH * 1.4));
              opticalPersons.push({
                bbox: [pX, pY, pW, pH],
                label: '👤 Person (Warming AI...)'
              });
            }
            detectedPersonBoxes = opticalPersons;
          }

          const offsets = manualOffsetsRef.current;
          const finalPersonCount = Math.max(0, detectedPersonBoxes.length + offsets.p);
          const finalLightCount = Math.max(0, detectedLightBoxes.length + offsets.l);
          const finalAcCount = Math.max(0, detectedAcBoxes.length + offsets.a);
          const estWatts = (finalPersonCount * 35) + (finalLightCount * 80) + (finalAcCount * 1800);
          const estLux = Math.round(avgLuma * 2.8);

          detectionCacheRef.current = {
            persons: detectedPersonBoxes,
            lights: detectedLightBoxes,
            acs: detectedAcBoxes,
            personCount: finalPersonCount,
            lightCount: finalLightCount,
            acCount: finalAcCount,
            totalWatts: estWatts,
            lux: estLux
          };

          setDetectedCount(finalPersonCount);
          setDetectedLights(finalLightCount);
          setDetectedAcs(finalAcCount);
          setTotalEstimatedWatts(estWatts);
          setLuxLevel(estLux);
        } catch (e) {
          console.warn('Vision engine pass:', e);
        }
      }

      // =============================================================
      // Live Visual Bounding Boxes Render (Synced via filterModeRef)
      // =============================================================
      const cache = detectionCacheRef.current;
      const activeFilter = filterModeRef.current;

      // 1. Draw Lighting Fixtures (Amber Gold #f59e0b)
      if (activeFilter === 'all' || activeFilter === 'lights') {
        cache.lights.forEach((light) => {
          const [x, y, w, h] = light.bbox;
          ctx.strokeStyle = '#f59e0b';
          ctx.lineWidth = 2.5;
          ctx.shadowColor = '#f59e0b';
          ctx.shadowBlur = 10;
          ctx.strokeRect(x, y, w, h);

          ctx.shadowBlur = 0;
          ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
          ctx.fillRect(x, y > 20 ? y - 18 : y, 160, 18);
          ctx.fillStyle = '#f59e0b';
          ctx.font = 'bold 11px monospace';
          ctx.fillText(light.label, x + 4, y > 20 ? y - 5 : y + 13);
        });
      }

      // 2. Draw AC Units (Electric Cyan #06b6d4)
      if (activeFilter === 'all' || activeFilter === 'ac') {
        cache.acs.forEach((ac) => {
          const [x, y, w, h] = ac.bbox;
          ctx.strokeStyle = '#06b6d4';
          ctx.lineWidth = 3;
          ctx.shadowColor = '#06b6d4';
          ctx.shadowBlur = 12;
          ctx.strokeRect(x, y, w, h);

          ctx.shadowBlur = 0;
          ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
          ctx.fillRect(x, y > 20 ? y - 18 : y, 195, 18);
          ctx.fillStyle = '#06b6d4';
          ctx.font = 'bold 11px monospace';
          ctx.fillText(ac.label, x + 4, y > 20 ? y - 5 : y + 13);
        });
      }

      // 3. Draw Persons (Neon Emerald #10b981)
      if (activeFilter === 'all' || activeFilter === 'persons') {
        cache.persons.forEach((person) => {
          const [x, y, w, h] = person.bbox;
          ctx.strokeStyle = '#10b981';
          ctx.lineWidth = 3;
          ctx.shadowColor = '#10b981';
          ctx.shadowBlur = 12;
          ctx.strokeRect(x, y, w, h);

          ctx.shadowBlur = 0;
          ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
          ctx.fillRect(x, y > 20 ? y - 18 : y, 170, 18);
          ctx.fillStyle = '#10b981';
          ctx.font = 'bold 11px monospace';
          ctx.fillText(person.label, x + 4, y > 20 ? y - 5 : y + 13);
        });
      }

      // Live FPS Calculation
      framesRenderedRef.current++;
      if (now - lastFpsTimeRef.current >= 1000) {
        const measuredFps = Math.round((framesRenderedRef.current * 1000) / (now - lastFpsTimeRef.current)) || 30;
        fpsRef.current = measuredFps;
        setFps(measuredFps);
        framesRenderedRef.current = 0;
        lastFpsTimeRef.current = now;
      }

      // Emit Lightweight Pure JSON Telemetry every 300ms
      if (now - lastEmitTimeRef.current >= 300) {
        lastEmitTimeRef.current = now;
        emitTelemetryJson();
      }

      animFrameRef.current = requestAnimationFrame(visionLoop);
    };

    animFrameRef.current = requestAnimationFrame(visionLoop);
  };

  const emitTelemetryJson = () => {
    const cache = detectionCacheRef.current;
    const activeFilter = filterModeRef.current;
    const payload = {
      type: 'camera:phone_update',
      token,
      roomId: roomInfo.roomId || 'main-204',
      personCount: activeFilter === 'ac' || activeFilter === 'lights' ? 0 : cache.personCount,
      lightCount: activeFilter === 'persons' ? 0 : cache.lightCount,
      acCount: activeFilter === 'persons' ? 0 : cache.acCount,
      totalWatts: cache.totalWatts,
      luxLevel: cache.lux,
      fps: fpsRef.current || 30,
      timestamp: Date.now()
    };

    if (socketRef.current && socketRef.current.connected) {
      socketRef.current.emit('camera:stream_data', payload);
    }
    if (peerClientRef.current) {
      peerClientRef.current.send(payload);
    }
  };

  // 7. Low-Latency Visual Preview Stream (Every 500ms at 320px JPEG = ~8KB/frame)
  const startLowLatencyPreviewStream = () => {
    if (previewIntervalRef.current) clearInterval(previewIntervalRef.current);

    previewIntervalRef.current = setInterval(() => {
      if (!videoRef.current || videoRef.current.readyState < 2) return;

      if (!previewCanvasRef.current) {
        previewCanvasRef.current = document.createElement('canvas');
      }
      const canvas = previewCanvasRef.current;
      const video = videoRef.current;

      const targetW = 320;
      const scale = targetW / (video.videoWidth || 640);
      const targetH = Math.round((video.videoHeight || 480) * scale);

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, targetW, targetH);

      // Burn bounding boxes directly into the preview frame for desktop Vision Lab
      const cache = detectionCacheRef.current;

      cache.lights.forEach((light) => {
        const [x, y, w, h] = light.bbox;
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2;
        ctx.strokeRect(x * scale, y * scale, w * scale, h * scale);
      });

      cache.acs.forEach((ac) => {
        const [x, y, w, h] = ac.bbox;
        ctx.strokeStyle = '#06b6d4';
        ctx.lineWidth = 2;
        ctx.strokeRect(x * scale, y * scale, w * scale, h * scale);
      });

      cache.persons.forEach((person) => {
        const [x, y, w, h] = person.bbox;
        ctx.strokeStyle = '#10b981';
        ctx.lineWidth = 2;
        ctx.strokeRect(x * scale, y * scale, w * scale, h * scale);
      });

      try {
        const jpegData = canvas.toDataURL('image/jpeg', 0.55);
        const activeFilter = filterModeRef.current;
        const payload = {
          type: 'camera:phone_update',
          token,
          roomId: roomInfo.roomId || 'main-204',
          personCount: activeFilter === 'ac' || activeFilter === 'lights' ? 0 : cache.personCount,
          lightCount: activeFilter === 'persons' ? 0 : cache.lightCount,
          acCount: activeFilter === 'persons' ? 0 : cache.acCount,
          totalWatts: cache.totalWatts,
          luxLevel: cache.lux,
          fps: fpsRef.current || 30,
          preview: jpegData,
          timestamp: Date.now()
        };
        if (socketRef.current && socketRef.current.connected) {
          socketRef.current.emit('camera:stream_data', payload);
        }
        if (peerClientRef.current) {
          peerClientRef.current.send(payload);
        }
      } catch (err) {
        console.warn('Preview capture failed:', err);
      }
    }, 500);
  };

  // Instant Manual Fine-Tuning Adjusters
  const adjustTarget = (type, delta) => {
    if (type === 'person') setManualOffsetP((prev) => prev + delta);
    if (type === 'light') setManualOffsetL((prev) => prev + delta);
    if (type === 'ac') setManualOffsetA((prev) => prev + delta);
  };

  if (tokenStatus === 'invalid' || tokenStatus === 'expired') {
    return (
      <div className="min-h-screen bg-[#070B14] text-slate-100 flex items-center justify-center p-4">
        <div className="max-w-md w-full p-6 rounded-3xl glass-panel bg-black/60 border border-rose-500/30 text-center space-y-4">
          <AlertTriangle className="w-12 h-12 text-rose-400 mx-auto" />
          <h2 className="text-lg font-bold text-white">
            {tokenStatus === 'expired' ? 'Pairing Token Expired' : 'Invalid Pairing Token'}
          </h2>
          <p className="text-xs text-slate-300 leading-relaxed">{tokenErrorMsg}</p>
          <div className="pt-2 flex flex-col gap-2">
            <Link
              to="/pair"
              className="w-full py-2.5 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-500 text-black font-bold text-xs"
            >
              Enter 6-Digit Code
            </Link>
            <Link
              to="/vision"
              className="w-full py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-slate-200 font-semibold text-xs"
            >
              Back to Vision Lab
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#070B14] text-slate-100 flex flex-col p-4 select-none">
      {/* Top Mobile Header */}
      <div className="flex items-center justify-between pb-3 border-b border-white/10">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-emerald-500 to-cyan-400 p-0.5 shadow-md">
            <div className="w-full h-full bg-[#080C14] rounded-[10px] flex items-center justify-center">
              <Zap className="w-4 h-4 text-emerald-400" />
            </div>
          </div>
          <div>
            <h1 className="text-sm font-bold text-white leading-tight">AuraSync Mobile Vision</h1>
            <p className="text-[10px] text-slate-400 font-mono">Token: {token?.slice(0, 8)} • DSATM</p>
          </div>
        </div>

        {/* Status Chip (AI Ready + Standby/Live) */}
        <div className="flex items-center gap-2">
          <div
            className={`px-2 py-0.5 rounded-full text-[10px] font-mono border ${
              aiModelReady
                ? 'bg-cyan-500/15 border-cyan-500/30 text-cyan-300'
                : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
            }`}
          >
            {aiModelReady ? 'COCO-SSD Ready' : 'AI Loading...'}
          </div>
          {cameraState === 'active' ? (
            <div className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-xs font-mono font-bold text-emerald-300 animate-pulse">
              <Radio className="w-3.5 h-3.5 text-emerald-400" />
              <span>LIVE ({fps || 30} FPS)</span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-800 border border-white/10 text-[11px] font-mono text-slate-400">
              <span className="w-2 h-2 rounded-full bg-slate-500" />
              <span>{peerStatus === 'connected' ? 'Paired' : 'Standby'}</span>
            </div>
          )}
        </div>
      </div>

      {/* =========================================================================
          SCREEN 1: STANDBY / BROADCAST CONTROL (ONLY SHOWN BEFORE BROADCASTING)
          Fixes: The UI MUST ONLY show detection numbers when live broadcasting!
         ========================================================================= */}
      {cameraState !== 'active' && (
        <div className="flex-1 flex flex-col items-center justify-center p-4 my-auto text-center space-y-6 max-w-sm mx-auto">
          <div className="w-20 h-20 rounded-3xl bg-gradient-to-tr from-emerald-500/20 via-cyan-500/20 to-transparent border border-cyan-500/30 flex items-center justify-center shadow-2xl">
            <Camera className="w-10 h-10 text-cyan-400" />
          </div>

          <div className="space-y-2">
            <span className="text-[10px] uppercase font-bold text-cyan-400 tracking-wider block bg-cyan-500/10 py-1 px-3 rounded-full border border-cyan-500/20 w-fit mx-auto">
              DSATM Lab 204 • Edge Vision Sensor
            </span>
            <h2 className="text-xl font-black text-white">Ready to Stream Camera</h2>
            <p className="text-xs text-slate-400 leading-relaxed max-w-xs">
              Tap below to turn on the camera and broadcast real-time detection of Persons, Lighting fixtures, and Air Conditioners to the campus twin.
            </p>
          </div>

          {/* Facing Mode Selector */}
          <div className="flex items-center gap-2 p-1.5 rounded-2xl bg-black/60 border border-white/10 text-xs font-semibold w-full">
            <button
              onClick={() => setFacingMode('environment')}
              className={`flex-1 py-2 rounded-xl transition ${
                facingMode === 'environment'
                  ? 'bg-cyan-500/20 border border-cyan-500/40 text-cyan-300 font-bold'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              📷 Rear Camera
            </button>
            <button
              onClick={() => setFacingMode('user')}
              className={`flex-1 py-2 rounded-xl transition ${
                facingMode === 'user'
                  ? 'bg-cyan-500/20 border border-cyan-500/40 text-cyan-300 font-bold'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              🤳 Front Camera
            </button>
          </div>

          {/* Start Broadcast Button */}
          <button
            onClick={startBroadcast}
            disabled={cameraState === 'starting'}
            className="w-full py-4 px-6 rounded-2xl bg-gradient-to-r from-emerald-500 to-cyan-500 text-black font-black text-sm shadow-xl shadow-emerald-500/30 active:scale-95 transition flex items-center justify-center gap-2 disabled:opacity-50"
          >
            {cameraState === 'starting' ? (
              <>
                <RefreshCw className="w-5 h-5 animate-spin" />
                <span>Opening Hardware Sensor...</span>
              </>
            ) : (
              <>
                <Radio className="w-5 h-5 text-black" />
                <span>Start Live Camera Broadcast</span>
              </>
            )}
          </button>

          {cameraState === 'denied' && (
            <div className="p-3 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs text-left space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-rose-400" />
                <span>Camera Access Blocked</span>
              </div>
              <p className="text-[11px] text-slate-300">{cameraErrorDetail}</p>
            </div>
          )}
        </div>
      )}

      {/* =========================================================================
          SCREEN 2: LIVE BROADCASTING ACTIVE (ONLY SHOWN WHEN CAMERA IS STREAMING!)
         ========================================================================= */}
      {cameraState === 'active' && (
        <>
          {/* Target Filter Mode Bar */}
          <div className="my-2 p-1 rounded-2xl glass-panel bg-black/60 border border-white/10 flex items-center justify-between text-[11px] font-semibold">
            <button
              onClick={() => setFilterMode('all')}
              className={`flex-1 py-1.5 px-2 rounded-xl transition text-center ${
                filterMode === 'all' ? 'bg-emerald-600 text-white shadow' : 'text-slate-400 hover:text-white'
              }`}
            >
              🎯 All
            </button>
            <button
              onClick={() => setFilterMode('ac')}
              className={`flex-1 py-1.5 px-2 rounded-xl transition text-center ${
                filterMode === 'ac' ? 'bg-cyan-600 text-white shadow' : 'text-slate-400 hover:text-white'
              }`}
            >
              ❄️ AC Only
            </button>
            <button
              onClick={() => setFilterMode('lights')}
              className={`flex-1 py-1.5 px-2 rounded-xl transition text-center ${
                filterMode === 'lights' ? 'bg-amber-600 text-white shadow' : 'text-slate-400 hover:text-white'
              }`}
            >
              💡 Lights
            </button>
            <button
              onClick={() => setFilterMode('persons')}
              className={`flex-1 py-1.5 px-2 rounded-xl transition text-center ${
                filterMode === 'persons' ? 'bg-purple-600 text-white shadow' : 'text-slate-400 hover:text-white'
              }`}
            >
              👤 People
            </button>
          </div>

          {/* Live Multi-Object Output HUD (Visible ONLY while broadcasting!) */}
          <div className="mb-2.5 p-3 rounded-2xl bg-cyan-950/40 border border-cyan-500/30 space-y-2 text-xs animate-in fade-in duration-200">
            <div className="flex items-center justify-between">
              <div>
                <span className="text-[10px] uppercase font-bold text-cyan-400 tracking-wider block">
                  DSATM Lab 204 • Live Detection
                </span>
                <span className="font-semibold text-white">Broadcasting Camera Output</span>
              </div>
              <div className="text-right font-mono">
                <span className="text-[10px] text-slate-400 block">Total Est. Load</span>
                <span className="text-sm font-bold text-emerald-400">{(totalEstimatedWatts / 1000).toFixed(2)} kW</span>
              </div>
            </div>

            {/* 3 Real-time Target Counters with Tuning Controls */}
            <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-[11px]">
              {/* Persons */}
              <div className="p-2 rounded-xl bg-black/50 border border-white/10 flex flex-col items-center">
                <span className="text-slate-400 text-[10px]">👤 Persons</span>
                <span className="text-emerald-400 font-bold text-base my-0.5">{detectedCount}</span>
                <div className="flex gap-1 mt-1">
                  <button
                    onClick={() => adjustTarget('person', -1)}
                    className="w-5 h-5 rounded bg-white/10 text-white font-bold flex items-center justify-center text-xs active:scale-90"
                  >
                    -
                  </button>
                  <button
                    onClick={() => adjustTarget('person', 1)}
                    className="w-5 h-5 rounded bg-emerald-500 text-black font-bold flex items-center justify-center text-xs active:scale-90"
                  >
                    +
                  </button>
                </div>
              </div>

              {/* Lights */}
              <div className="p-2 rounded-xl bg-black/50 border border-white/10 flex flex-col items-center">
                <span className="text-slate-400 text-[10px]">💡 Lights</span>
                <span className="text-amber-400 font-bold text-base my-0.5">{detectedLights}</span>
                <div className="flex gap-1 mt-1">
                  <button
                    onClick={() => adjustTarget('light', -1)}
                    className="w-5 h-5 rounded bg-white/10 text-white font-bold flex items-center justify-center text-xs active:scale-90"
                  >
                    -
                  </button>
                  <button
                    onClick={() => adjustTarget('light', 1)}
                    className="w-5 h-5 rounded bg-amber-500 text-black font-bold flex items-center justify-center text-xs active:scale-90"
                  >
                    +
                  </button>
                </div>
              </div>

              {/* AC Units */}
              <div className="p-2 rounded-xl bg-black/50 border border-white/10 flex flex-col items-center">
                <span className="text-slate-400 text-[10px]">❄️ AC Units</span>
                <span className="text-cyan-400 font-bold text-base my-0.5">{detectedAcs}</span>
                <div className="flex gap-1 mt-1">
                  <button
                    onClick={() => adjustTarget('ac', -1)}
                    className="w-5 h-5 rounded bg-white/10 text-white font-bold flex items-center justify-center text-xs active:scale-90"
                  >
                    -
                  </button>
                  <button
                    onClick={() => adjustTarget('ac', 1)}
                    className="w-5 h-5 rounded bg-cyan-500 text-black font-bold flex items-center justify-center text-xs active:scale-90"
                  >
                    +
                  </button>
                </div>
              </div>
            </div>

            {/* Ghost Gap Warning */}
            {detectedCount === 0 && (detectedLights > 0 || detectedAcs > 0) && (
              <div className="p-2 rounded-xl bg-amber-500/20 border border-amber-500/40 text-amber-300 font-bold text-[10px] flex items-center gap-1.5 animate-pulse">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>Ghost Load: {detectedLights} Light(s) & {detectedAcs} AC(s) ON in vacant room!</span>
              </div>
            )}
          </div>

          {/* Main Video Viewport with Live Target Boxes */}
          <div className="relative w-full aspect-4/3 rounded-3xl overflow-hidden bg-black border border-white/15 flex items-center justify-center shadow-2xl">
            <video
              ref={videoRef}
              className="absolute inset-0 w-full h-full object-cover"
              playsInline
              muted
              autoPlay
            />
            <canvas
              ref={overlayCanvasRef}
              className="absolute inset-0 w-full h-full object-cover pointer-events-none"
            />
          </div>

          {/* Active Broadcast Controls */}
          <div className="mt-3 flex items-center justify-between p-3 rounded-2xl glass-panel bg-white/5 border border-white/10 text-xs">
            <div className="flex items-center gap-2">
              <button
                onClick={toggleFacingMode}
                className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-slate-200 font-semibold flex items-center gap-1.5 active:scale-95"
              >
                <RotateCw className="w-3.5 h-3.5 text-cyan-400" />
                <span>{facingMode === 'environment' ? 'Rear' : 'Front'}</span>
              </button>

              <button
                onClick={stopBroadcast}
                className="px-3 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 font-semibold flex items-center gap-1 active:scale-95"
              >
                <Power className="w-3.5 h-3.5 text-rose-400" />
                <span>Stop Broadcast</span>
              </button>
            </div>

            <div className="flex items-center gap-2 font-mono text-[11px] text-slate-400">
              <span className="text-emerald-400 font-bold">{fps || 45} FPS</span>
              {wakeLockActive && (
                <span className="text-cyan-400 flex items-center gap-1">
                  <Lock className="w-3 h-3" />
                  <span className="text-[9px]">AWAKE</span>
                </span>
              )}
            </div>
          </div>
        </>
      )}

      {/* Footer Navigation */}
      <div className="mt-auto pt-4 flex items-center justify-between text-[11px] text-slate-500">
        <span>AuraSync Edge Vision • DSATM Lab 204</span>
        <button
          onClick={() => {
            setManualOffsetP(0);
            setManualOffsetL(0);
            setManualOffsetA(0);
          }}
          className="text-cyan-400 underline font-semibold"
        >
          Reset Offsets
        </button>
      </div>
    </div>
  );
}
