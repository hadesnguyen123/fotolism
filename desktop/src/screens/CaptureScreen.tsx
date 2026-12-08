/**
 * @file CaptureScreen.tsx
 * Màn hình chụp ảnh chính của Kiosk (Photobooth & Selfbooth):
 * điều khiển luồng đếm ngược tự động, nút chụp từ xa, LiveView gương thời gian thực,
 * gọi chụp ảnh Canon EDSDK với Idempotency, lưu ảnh RAW và gọi tiến trình AI làm đẹp nền.
 * Phụ thuộc: react, store/appStore, components/BeautyCameraView, lib/canvasCompositor, lib/api.
 */

import ConnectedReferenceView from '../components/reference/ConnectedReferenceView'
import { useState, useRef, useEffect, useCallback } from 'react'
import {
    useAppStore,
    COLOR_FILTERS,
    SELFBOOTH_FILTERS,
    type CapturedPhoto,
} from '../store/appStore'
import { fotolismApi, isBrowser, mockApi, api } from '../lib/api'
import { cloudSyncService } from '../services/cloudSyncService'
import {
    FILE_PREFIX_SHOT,
    FILE_PREFIX_SELF,
    DEFAULT_SELFBOOTH_DURATION_SECONDS,
    isRemoteTriggerEvent,
    CANON_DAEMON_BASE_URL,
    resolveAssetUrl,
} from '../lib/constants'
import {
    BeautyCameraView,
    type BeautyCameraHandle,
} from '../components/BeautyCameraView'
import { CaptureAspectGuide } from '../components/capture/CaptureAspectGuide'
import { LiveSlotsDock } from '../components/capture/LiveSlotsDock'
import { PhotoboothCaptureGuideModal } from '../components/capture/PhotoboothCaptureGuideModal'
import { BouncingStarLoadingModal } from '../components/BouncingStarLoadingModal'
import { cropImageToAspect } from '../lib/canvasCompositor'
import { Camera, Palette, Loader2, Clock, Grid3x3, Sun } from 'lucide-react'
import './CaptureScreen.css'
import { isPhotoEnhanced } from '../lib/enhanceState'
import { formatLocalSessionFolder, isTestSessionPin } from '../lib/pinUtils'
import {
    fromFileUrl,
    planMissingSlotsWithBackup,
    toFileUrl,
} from '../lib/photoboothSlotIntegrity'

// ── Giả lập âm thanh màn trập cơ học "TÁCH!" dứt khoát 1 lần duy nhất qua Web Audio API ──
function playCameraShutterSound() {
    try {
        const AudioContextClass =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext: typeof AudioContext })
                .webkitAudioContext
        if (!AudioContextClass) return
        const ctx = new AudioContextClass()
        const now = ctx.currentTime

        // 1 Tiếng "TÁCH!" cơ học dứt khoát duy nhất (Single crisp shutter click)
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'triangle'
        osc.frequency.setValueAtTime(1100, now)
        osc.frequency.exponentialRampToValueAtTime(80, now + 0.045)
        gain.gain.setValueAtTime(0.45, now)
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045)
        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start(now)
        osc.stop(now + 0.05)
    } catch {}
}

export default function CaptureScreen() {
    const {
        session,
        setScreen,
        setSessionPhotos,
        countdownSeconds,
        setCountdownSeconds,
        selectedLayout,
        selectedFrameSize,
        selectedCopies,
        selectedFilter,
        selectFilter,
        ringLightEnabled,
        ringLightLevel,
        setRingLightEnabled,
        mirrorCamera,
        setCameras,
        selectCamera,
        eventConfig,
        beautyEnabled,
        setBeautyEnabled,
        slimFace,
        vLine,
        bigEyes,
        skinSmoothing,
        setSkinSmoothing,
        skinToneEvenness,
        blush,
        whiteningTone,
        brightnessAdjust,
        contrastAdjust,
        saturationAdjust,
        rosyTone,
        glowClarity,
        getBeautyFilterCss,
        startPhotoboothSessionTimer,
        clearPhotoboothSessionTimer,
    } = useAppStore()

    const videoRef = useRef<HTMLVideoElement | null>(null)
    const beautyCameraRef = useRef<BeautyCameraHandle>(null)
    const currentStreamRef = useRef<MediaStream | null>(null)
    const [activeMediaStream, setActiveMediaStream] =
        useState<MediaStream | null>(null)
    const pendingCapturesRef = useRef<Set<string>>(new Set())
    const totalShots = selectedLayout.photosCount || 4
    const isSelfboothMode = eventConfig.captureMode === 'selfbooth'

    // Popup hướng dẫn trước khi chụp cho Photobooth (chưa chạy đồng hồ 03:30 khi popup đang mở)
    const [showCaptureGuide, setShowCaptureGuide] = useState<boolean>(
        () => eventConfig.captureMode !== 'selfbooth'
    )

    const handleDismissCaptureGuide = useCallback(() => {
        setShowCaptureGuide(false)
        if (!isSelfboothMode) {
            startPhotoboothSessionTimer()
        }
    }, [isSelfboothMode, startPhotoboothSessionTimer])

    useEffect(() => {
        if (isSelfboothMode) return
        if (showCaptureGuide) {
            clearPhotoboothSessionTimer()
            return
        }
        if (!useAppStore.getState().photoboothSessionEndTime) {
            startPhotoboothSessionTimer()
        }
    }, [
        isSelfboothMode,
        showCaptureGuide,
        clearPhotoboothSessionTimer,
        startPhotoboothSessionTimer,
    ])

    useEffect(() => {
        if (isSelfboothMode) return
        return () => {
            useAppStore.getState().clearPhotoboothSessionTimer()
        }
    }, [isSelfboothMode])

    // Đảm bảo AI nhận diện khuôn mặt (MediaPipe) và làm mịn da (WebGL) luôn bật trên Live View
    useEffect(() => {
        if (!beautyEnabled) {
            setBeautyEnabled(true)
        }
        if (skinSmoothing <= 0) {
            setSkinSmoothing(45)
            setSkinSmoothing(60)
        }
    }, [beautyEnabled, skinSmoothing, setBeautyEnabled, setSkinSmoothing])

    // Xác định tỉ lệ và kích thước ô chuẩn 600 DPI theo Single Source of Truth:
    // - Khung 4 ảnh 2x6 (1200x3600): 1056 x 704 (tỉ lệ 3:2 = 1.5)
    // - Khung 4 ảnh 4x6 (2400x3600): 1088 x 1452 (tỉ lệ 272:363 ≈ 0.7493)
    // - Khung 9 ảnh 4x6 (2400x3600): 762 x 1162 (tỉ lệ 381:581 ≈ 0.6558)
    const is2x6 = selectedFrameSize === '2x6'
    const is9Grid = selectedLayout.photosCount === 9
    const targetSlotDimensions = is2x6
        ? { w: 1056, h: 704, label: '1056×704' }
        : is9Grid
          ? { w: 762, h: 1162, label: '762×1162' }
          : { w: 1088, h: 1452, label: '1088×1452' }

    // ── Tính toán khung vàng (Safe Area Viewfinder Guide) trong vùng Live View 3:2 ──
    // - Khung vàng sử dụng chính xác tỷ lệ của ô ảnh trong layout.
    // - Tự động co từ hai bên vào, căn giữa Live View.
    // - Ưu tiên giữ chiều cao tối đa (100%) trong Live View; tính lại chiều rộng theo tỷ lệ.
    // - Nếu chiều rộng vượt quá hiển thị, tự động thu nhỏ cả hai chiều để nằm trọn trong Live View.
    const slotAspect = targetSlotDimensions.w / targetSlotDimensions.h
    const liveAspect = 3 / 2
    const guideBoxStyle: React.CSSProperties =
        slotAspect <= liveAspect
            ? {
                  height: '100%',
                  width: `${((slotAspect / liveAspect) * 100).toFixed(4)}%`,
                  aspectRatio: `${targetSlotDimensions.w} / ${targetSlotDimensions.h}`,
              }
            : {
                  width: '100%',
                  height: `${((liveAspect / slotAspect) * 100).toFixed(4)}%`,
                  aspectRatio: `${targetSlotDimensions.w} / ${targetSlotDimensions.h}`,
              }

    const [hasCamera, setHasCamera] = useState<boolean>(false)
    const [activeFlyout, setActiveFlyout] = useState<'filter' | null>(null)

    // ── Trạng thái chung khi chụp ──
    const [isSessionActive, setIsSessionActive] = useState<boolean>(false)
    const [isCapturingShot, setIsCapturingShot] = useState<boolean>(false)
    const [currentCountdown, setCurrentCountdown] = useState<number>(3)
    const [showFlash, setShowFlash] = useState<boolean>(false)
    const [snapshotFlyer, setSnapshotFlyer] = useState<{
        photoUrl: string
        slotIndex: number
        isEdsdk?: boolean
    } | null>(null)
    const [justCapturedSlot, setJustCapturedSlot] = useState<number | null>(
        null
    )
    const [cameraFreezeFrame, setCameraFreezeFrame] = useState<string | null>(
        null
    )

    // ── Session ID cho Fotolism 2.2 SQLite & Idempotency (session_<mã pin>) ──
    const [sessionId] = useState<string>(() =>
        formatLocalSessionFolder(session?.pinCode || session?.sessionId)
    )

    // ── Chế độ PHOTOBOOTH CỔ ĐIỂN (Có Retake / Xóa ô xấu) ──
    const [slots, setSlots] = useState<(CapturedPhoto | null)[]>(
        Array(totalShots).fill(null)
    )
    // slotsRef luôn được cập nhật đồng bộ ngay trước mọi lời gọi setSlots để tránh render phụ ghi đè state cũ
    const slotsRef = useRef<(CapturedPhoto | null)[]>(slots)
    const [retakeSlotIndex, setRetakeSlotIndex] = useState<number | null>(null)
    // Số lần đã xóa chụp lại trong dải ảnh (tối đa xóa 2 ảnh trong toàn bộ dải ảnh chụp)
    const [slotDeleteCounts, setSlotDeleteCounts] = useState<
        Record<number, number>
    >({})
    const slotDeleteCountsRef = useRef<Record<number, number>>({})
    slotDeleteCountsRef.current = slotDeleteCounts
    const totalDeletedPhotos = Object.values(slotDeleteCounts).reduce(
        (sum, count) => sum + count,
        0
    )
    // Giới hạn lượt chụp lại: chỉ chụp lại từ đầu tối đa 1 lần
    const [sessionResetCount, setSessionResetCount] = useState<number>(0)
    // Trạng thái chờ xử lý AI Enhance trước khi chuyển sang màn hình Chọn Theme/Frame
    const [isAiProcessingBeforeTheme, setIsAiProcessingBeforeTheme] =
        useState<boolean>(false)
    const [aiProgressText, setAiProgressText] = useState<string>('')
    const [aiProcessingError, setAiProcessingError] = useState<string | null>(null)
    const isProceedingRef = useRef<boolean>(false)
    const isCapturingShotRef = useRef<boolean>(false)
    isCapturingShotRef.current = isCapturingShot
    const deletedPhotoIdsRef = useRef<Set<string>>(new Set())
    const slotGenerationsRef = useRef<Record<number, number>>({})
    const fotolismRootDirRef = useRef<string>('F:\\Fotolism_image')
    const proceedPhotoboothRef = useRef<
        ((options?: { allowPartialOnTimeout?: boolean }) => Promise<void>) | null
    >(null)

    useEffect(() => {
        if (!isBrowser) {
            void api.storage
                .getDownloadsPath()
                .then((res) => {
                    if (res?.success && res?.data?.path) {
                        fotolismRootDirRef.current = res.data.path
                    }
                })
                .catch(() => {})
        }
        // Đánh thức Canon Daemon và gia hạn shutdown timer
        if (CANON_DAEMON_BASE_URL) {
            fetch(`${CANON_DAEMON_BASE_URL}/wake`).catch(() => {})
        }

        // Khởi tạo phiên trong SQLite persistent session storage (FR-06)
        api.session
            ?.create({
                id: sessionId,
                status: 'ACTIVE',
                started_at: new Date().toISOString(),
                total_slots: totalShots,
                layout_id: selectedLayout?.id,
                payment_status: 'PAID',
                print_copies: selectedCopies || 1,
            })
            .catch(console.warn)
    }, [sessionId, totalShots, selectedLayout?.id, selectedCopies])

    // ── Chế độ SELFBOOTH (Chụp tự do không giới hạn & Bấm remote 2.5s hồi đèn flash) ──
    const SELFBOOTH_FLASH_RECYCLE_MS = 2500
    const [isSelfboothRunning, setIsSelfboothRunning] = useState<boolean>(false)
    const [selfboothLibrary, setSelfboothLibrary] = useState<CapturedPhoto[]>(
        []
    )
    // selfboothLibraryRef luôn được cập nhật đồng bộ trước mọi lời gọi setSelfboothLibrary để tránh race condition khi kết thúc phiên
    const selfboothLibraryRef = useRef(selfboothLibrary)
    const activeSessionIdRef = useRef(sessionId)
    activeSessionIdRef.current = sessionId
    const prefetchedBatchesRef = useRef<Set<number>>(new Set())
    const enqueuedSelfboothIdsRef = useRef<Set<string>>(new Set())

    const ensureSelfboothPrefetched = useCallback(
        (photoIndex: number) => {
            if (!isSelfboothMode) return
            const batchStart = Math.floor((Math.max(1, photoIndex) - 1) / 50) * 50 + 1
            if (prefetchedBatchesRef.current.has(batchStart)) return
            prefetchedBatchesRef.current.add(batchStart)
            const selfApi = isBrowser ? mockApi : fotolismApi
            const targetSessionId = formatLocalSessionFolder(
                session?.pinCode || sessionId
            )
            void selfApi.storage
                .prefetchSelfboothUrls({
                    sessionId: targetSessionId,
                    customerName: session?.customerName || undefined,
                    cmsUrl: cloudSyncService.getCmsUrl(),
                    startIndex: batchStart,
                    count: 50,
                })
                .catch((err) => {
                    console.warn('[Selfbooth] Prefetch URLs warning:', err)
                })
        },
        [isSelfboothMode, isBrowser, session?.pinCode, session?.customerName, sessionId]
    )

    useEffect(() => {
        if (isSelfboothMode) {
            ensureSelfboothPrefetched(1)
        }
    }, [isSelfboothMode, ensureSelfboothPrefetched])
    const [isCanonDaemonActive, setIsCanonDaemonActive] =
        useState<boolean>(false)
    const [showFinishConfirm, setShowFinishConfirm] = useState<boolean>(false)
    const [isFlashCoolingDown, setIsFlashCoolingDown] = useState<boolean>(false)
    const [selectedSelfboothPreviewId, setSelectedSelfboothPreviewId] =
        useState<string | null>(null)
    const [showSelfboothGrid, setShowSelfboothGrid] = useState<boolean>(true)
    const selfboothGalleryRef = useRef<HTMLDivElement | null>(null)

    useEffect(() => {
        if (!isSelfboothMode || selfboothLibrary.length === 0) return
        setSelectedSelfboothPreviewId(null)
        requestAnimationFrame(() => {
            if (selfboothGalleryRef.current) {
                selfboothGalleryRef.current.scrollLeft =
                    selfboothGalleryRef.current.scrollWidth
            }
        })
    }, [isSelfboothMode, selfboothLibrary.length])

    // Khởi động Camera thiết bị
    const startCamera = useCallback(
        async (deviceId?: string) => {
            // Gửi tín hiệu đánh thức camera daemon trước khi khởi động luồng
            if (CANON_DAEMON_BASE_URL) {
                fetch(`${CANON_DAEMON_BASE_URL}/wake`).catch(() => {})
            }
            // 0. Kiểm tra Canon Persistent Daemon (Direct EDSDK)
            const userCameraType = useAppStore.getState().cameraType
            let daemonActive = false
            try {
                const daemonRes = await (
                    isBrowser ? mockApi : fotolismApi
                ).camera.canonDaemonStatus?.()
                if (daemonRes?.success && daemonRes.data?.running) {
                    daemonActive = true
                }
            } catch {}

            // Lấy toàn bộ danh sách thiết bị video của hệ thống
            let allDevices: MediaDeviceInfo[] = []
            try {
                allDevices = await navigator.mediaDevices.enumerateDevices()
            } catch {}

            // Kiểm tra xem người dùng có đang cố tình chọn một webcam phụ (ví dụ webcam laptop) hay không
            const isExplicitNonCanonWebcam =
                Boolean(deviceId) &&
                deviceId !== 'canon-daemon-stream' &&
                !/canon|eos/i.test(deviceId || '') &&
                allDevices.some(
                    (d) =>
                        d.deviceId === deviceId && !/canon|eos/i.test(d.label)
                )

            // NẾU Canon Daemon đang hoạt động và không chọn webcam phụ khác -> BẮT BUỘC dùng luồng Canon EDSDK trực tiếp
            if (
                daemonActive &&
                !isExplicitNonCanonWebcam &&
                userCameraType !== 'laptop'
            ) {
                if (currentStreamRef.current) {
                    currentStreamRef.current
                        .getTracks()
                        .forEach((track) => track.stop())
                    currentStreamRef.current = null
                }
                setActiveMediaStream(null)
                setIsCanonDaemonActive(true)
                selectCamera('canon-daemon-stream')
                setHasCamera(true)

                // Lọc bỏ HOÀN TOÀN driver ảo EOS Webcam Utility (DirectShow) để không bao giờ chiếm cổng USB của máy ảnh
                const nonCanonDevices = allDevices
                    .filter(
                        (d) =>
                            d.kind === 'videoinput' &&
                            !/eos|canon/i.test(d.label)
                    )
                    .map((d, index) => ({
                        id: d.deviceId,
                        name: d.label || `Webcam ${index + 1}`,
                    }))

                const cameraList = [
                    {
                        id: 'canon-daemon-stream',
                        name: '📸 Máy ảnh Canon EOS (EDSDK Trực Tiếp - Chuẩn)',
                    },
                    ...nonCanonDevices,
                ]
                setCameras(cameraList)
                return
            }

            setIsCanonDaemonActive(false)
            if (currentStreamRef.current) {
                currentStreamRef.current
                    .getTracks()
                    .forEach((track) => track.stop())
                currentStreamRef.current = null
            }

            try {
                // 1. Quét danh sách thiết bị webcam thông thường
                const videoDevices = allDevices
                    .filter((d) => d.kind === 'videoinput')
                    .map((d, index) => {
                        let displayName = d.label || `Camera ${index + 1}`
                        if (/eos|canon/i.test(displayName)) {
                            displayName = '📷 Máy ảnh Canon EOS (DirectShow)'
                        }
                        return {
                            id: d.deviceId,
                            name: displayName,
                        }
                    })

                if (daemonActive) {
                    videoDevices.unshift({
                        id: 'canon-daemon-stream',
                        name: '📸 Máy ảnh Canon EOS (EDSDK Trực Tiếp - Chuẩn)',
                    })
                }

                if (videoDevices.length > 0) {
                    setCameras(videoDevices)
                }

                // Ưu tiên chọn camera
                let targetId = deviceId
                if (!targetId) {
                    const storedId = useAppStore.getState().selectedCameraId
                    const storedDev = videoDevices.find(
                        (d) => d.id === storedId
                    )
                    if (storedDev) {
                        targetId = storedId || undefined
                    } else {
                        targetId = videoDevices[0]?.id
                        if (targetId) selectCamera(targetId)
                    }
                }

                if (targetId === 'canon-daemon-stream') {
                    setIsCanonDaemonActive(true)
                    setHasCamera(true)
                    return
                }

                const videoConstraints: MediaTrackConstraints = {
                    width: { ideal: 1920 },
                    height: { ideal: 1080 },
                    frameRate: { ideal: 30 },
                }

                let stream: MediaStream
                try {
                    stream = await navigator.mediaDevices.getUserMedia({
                        video: targetId
                            ? {
                                  ...videoConstraints,
                                  deviceId: { exact: targetId },
                              }
                            : videoConstraints,
                        audio: false,
                    })
                } catch {
                    stream = await navigator.mediaDevices.getUserMedia({
                        video: targetId
                            ? {
                                  ...videoConstraints,
                                  deviceId: { ideal: targetId },
                              }
                            : true,
                        audio: false,
                    })
                }

                currentStreamRef.current = stream
                setActiveMediaStream(stream)

                const actualTrack = stream.getVideoTracks()[0]
                const actualDeviceId =
                    actualTrack?.getSettings()?.deviceId || targetId
                if (actualDeviceId) {
                    selectCamera(actualDeviceId)
                }

                if (videoRef.current) {
                    videoRef.current.srcObject = stream
                    videoRef.current
                        .play()
                        .catch((e) => console.warn('Play video error:', e))
                }

                setHasCamera(true)
            } catch (err) {
                console.warn(
                    'Cannot connect camera with constraints, trying fallback:',
                    err
                )
                try {
                    const fallbackStream =
                        await navigator.mediaDevices.getUserMedia({
                            video: true,
                            audio: false,
                        })
                    currentStreamRef.current = fallbackStream
                    setActiveMediaStream(fallbackStream)
                    const actualTrack = fallbackStream.getVideoTracks()[0]
                    const fallbackId = actualTrack?.getSettings()?.deviceId
                    if (fallbackId) {
                        selectCamera(fallbackId)
                    }
                    if (videoRef.current) {
                        videoRef.current.srcObject = fallbackStream
                        videoRef.current.play().catch(() => {})
                    }
                    setHasCamera(true)
                } catch (fallbackErr) {
                    console.error('All camera attempts failed:', fallbackErr)
                    setHasCamera(false)
                }
            }
        },
        [setCameras, selectCamera]
    )

    useEffect(() => {
        // Chỉ reset bộ lọc khi ở chế độ Photobooth, Selfbooth đã chọn màu ở bước trước
        if (!isSelfboothMode) {
            selectFilter(COLOR_FILTERS[0])
        }
    }, [isSelfboothMode, selectFilter])

    useEffect(() => {
        const initialId = useAppStore.getState().selectedCameraId
        startCamera(initialId || undefined)

        return () => {
            if (currentStreamRef.current) {
                currentStreamRef.current
                    .getTracks()
                    .forEach((track) => track.stop())
                currentStreamRef.current = null
            }
        }
    }, [startCamera])

    // Tự động phát hiện và kết nối lại máy ảnh Canon EOS ngay khi máy bật nguồn hoặc cắm lại cáp USB
    useEffect(() => {
        if (isCanonDaemonActive) return

        const probeTimer = setInterval(async () => {
            try {
                const currentCameraType = useAppStore.getState().cameraType
                if (currentCameraType === 'laptop') return
                const daemonRes = await (
                    isBrowser ? mockApi : fotolismApi
                ).camera.canonDaemonStatus?.()
                if (daemonRes?.success && daemonRes.data?.running) {
                    console.log(
                        '⚡ [CaptureScreen] Canon EOS Daemon detected active, auto-switching to live stream...'
                    )
                    startCamera('canon-daemon-stream')
                }
            } catch {}
        }, 2000)

        return () => clearInterval(probeTimer)
    }, [isCanonDaemonActive, startCamera])

    const finishSelfboothRef = useRef<() => void>(() => {})

    // Tự động kích hoạt phiên Selfbooth (theo gói 5p/7p/10p)
    useEffect(() => {
        if (isSelfboothMode) {
            setIsSelfboothRunning(true)
            setIsSessionActive(true)
        }
    }, [isSelfboothMode])

    // Đồng hồ đếm ngược thời gian chụp Selfbooth theo gói trên mã PIN CMS (5p / 7p / 10p -> 00:00). Hết giờ tự động out ra review
    const totalDuration =
        (session?.durationSeconds && session.durationSeconds > 0
            ? session.durationSeconds
            : null) ||
        eventConfig.selfboothDurationSeconds ||
        DEFAULT_SELFBOOTH_DURATION_SECONDS
    const [selfboothSecondsLeft, setSelfboothSecondsLeft] =
        useState<number>(totalDuration)
    const isAutoFinishingRef = useRef<boolean>(false)

    useEffect(() => {
        setSelfboothSecondsLeft(totalDuration)
    }, [totalDuration, session?.sessionId])

    useEffect(() => {
        if (!isSelfboothMode || !isSelfboothRunning) return
        const timer = setInterval(() => {
            setSelfboothSecondsLeft((prev) => {
                if (prev <= 1) {
                    clearInterval(timer)
                    if (!isAutoFinishingRef.current) {
                        isAutoFinishingRef.current = true
                        finishSelfboothRef.current()
                    }
                    return 0
                }
                return prev - 1
            })
        }, 1000)
        return () => clearInterval(timer)
    }, [isSelfboothMode, isSelfboothRunning])

    // Định dạng thời gian trôi qua dạng mm:ss
    function formatElapsedTime(sec: number): string {
        const mins = Math.floor(sec / 60)
        const secs = sec % 60
        return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    }

    // Lắng nghe phím Remote (Rapoo R100 / USB Clicker / Bluetooth) trong chế độ Selfbooth
    useEffect(() => {
        if (!isSelfboothMode) return

        const handleRemoteKeyDown = (e: KeyboardEvent) => {
            // Bỏ qua nếu đang gõ text vào input
            if (
                e.target instanceof HTMLInputElement ||
                e.target instanceof HTMLTextAreaElement
            )
                return
            // Chặn ngay lập tức nếu đang trong quá trình chụp hoặc đèn flash đang nạp hồi 2.5s
            if (isCapturingShot || isFlashCoolingDown) return

            // Kiểm tra phím bấm từ Remote Rapoo R100 (PageDown, PageUp, Dot, Arrows, Space, Enter...)
            if (isRemoteTriggerEvent(e)) {
                e.preventDefault()
                handleTakeSelfboothShot()
            }
        }

        window.addEventListener('keydown', handleRemoteKeyDown)
        return () => window.removeEventListener('keydown', handleRemoteKeyDown)
    }, [
        isSelfboothMode,
        isCapturingShot,
        isFlashCoolingDown,
        isSelfboothRunning,
        handleTakeSelfboothShot,
    ])

    // Chụp 1 khung hình từ video sang DataURL với bảo đảm không bao giờ trả về ảnh đen
    function grabVideoFrame(): string {
        // 1. Chụp từ WebGL Beauty Camera (đã có kiểm tra readPixels chống đen do swapchain)
        if (beautyCameraRef.current) {
            const liveFrame = beautyCameraRef.current.captureFrame()
            if (
                liveFrame &&
                liveFrame.length > 1000 &&
                !liveFrame.startsWith('data:,')
            ) {
                return liveFrame
            }
        }

        // 2. Dự phòng trực tiếp: Canvas 2D lấy từ video element đang chạy
        const video =
            beautyCameraRef.current?.getVideoElement() || videoRef.current
        if (video && (video.videoWidth > 0 || video.readyState >= 2)) {
            const w = video.videoWidth || 1920
            const h = video.videoHeight || 1080
            const canvas = document.createElement('canvas')
            canvas.width = w
            canvas.height = h
            const ctx = canvas.getContext('2d')

            if (ctx) {
                const beautyFilter = getBeautyFilterCss()
                if (beautyFilter && beautyFilter !== 'none') {
                    ctx.filter = beautyFilter
                }

                // Kiosk: Ảnh chụp xong luôn luôn lật gương
                ctx.translate(w, 0)
                ctx.scale(-1, 1)

                ctx.drawImage(video, 0, 0, w, h)
                const fallbackDataUrl = canvas.toDataURL('image/jpeg', 0.98)
                if (fallbackDataUrl && fallbackDataUrl.length > 1000) {
                    return fallbackDataUrl
                }
            }
        }

        // 3. Fallback an toàn tuyệt đối: Sinh ảnh nền chuẩn 1920x1080 chất lượng cao để đảm bảo luôn có ảnh tải lên Drive
        try {
            const fallbackCanvas = document.createElement('canvas')
            fallbackCanvas.width = 1920
            fallbackCanvas.height = 1080
            const fbCtx = fallbackCanvas.getContext('2d')
            if (fbCtx) {
                const grad = fbCtx.createLinearGradient(0, 0, 1920, 1080)
                grad.addColorStop(0, '#fdfaf8')
                grad.addColorStop(1, '#f7ebe6')
                fbCtx.fillStyle = grad
                fbCtx.fillRect(0, 0, 1920, 1080)

                fbCtx.fillStyle = '#502a1d'
                fbCtx.font = 'bold 54px sans-serif'
                fbCtx.textAlign = 'center'
                fbCtx.fillText('fotolism photobooth', 960, 520)

                fbCtx.fillStyle = '#8c7368'
                fbCtx.font = '28px sans-serif'
                fbCtx.fillText(new Date().toLocaleString('vi-VN'), 960, 590)

                return fallbackCanvas.toDataURL('image/jpeg', 0.95)
            }
        } catch {}

        return ''
    }

    // ══════════════════════════════════════════════════════════════════════════════
    // XỬ LÝ PHOTOBOOTH CỔ ĐIỂN (Retake / Xóa ô xấu)
    // ══════════════════════════════════════════════════════════════════════════════
    const filledSlotsCount = slots.filter(Boolean).length
    const isPhotoboothFull = filledSlotsCount === totalShots

    async function handleTakePhotoboothShot() {
        if (isCapturingShot || isFlashCoolingDown) return
        if (isPhotoboothFull && retakeSlotIndex === null) return

        // Xác định ô sẽ được gán ảnh vào
        let targetIndex = retakeSlotIndex
        if (targetIndex === null) {
            targetIndex = slots.findIndex((s) => s === null)
            if (targetIndex === -1) targetIndex = 0
        }

        setActiveFlyout(null)
        setIsSessionActive(true)
        setIsCapturingShot(true)

        try {
            const timestamp = Date.now()
            const shotGeneration = (slotGenerationsRef.current[targetIndex] || 0) + 1
            slotGenerationsRef.current[targetIndex] = shotGeneration
            const rawFileName = `${FILE_PREFIX_SHOT}_${targetIndex + 1}_${timestamp}.jpg`
            const rawSavePath = `${fotolismRootDirRef.current}\\sessions\\${sessionId}\\raw\\${rawFileName}`
            const api = isBrowser ? mockApi : fotolismApi

            // Đếm ngược mượt mà (3s, 5s hoặc 10s), giữ nguyên luồng video cho người dùng tạo dáng
            for (let c = countdownSeconds; c >= 1; c--) {
                setCurrentCountdown(c)
                await new Promise((r) => setTimeout(r, 1000))
            }

            // ── BẮT ẢNH TỨC THÌ TẠI 0s (KHÔNG BỊ LỆCH TƯ THẾ) ──────────────
            // 1. Chớp Flash và âm thanh màn trập cơ học "TÁCH!" dứt khoát
            if (!isCanonDaemonActive) {
                playCameraShutterSound()
            }
            setCurrentCountdown(0)
            setShowFlash(true)
            setTimeout(() => setShowFlash(false), 450)
            setIsFlashCoolingDown(true)
            setTimeout(
                () => setIsFlashCoolingDown(false),
                SELFBOOTH_FLASH_RECYCLE_MS
            )

            // 2. Chụp khung hình tại đúng 0s (người dùng đã cười tươi tạo dáng xong)
            // Giữ bản gốc toàn khung hình (`uncroppedLiveFrame`) để dùng làm fallback nếu Canon lỗi,
            // chỉ crop theo tỉ lệ ô (`photoDataUrl`) cho thumbnail hiển thị tức thì trên dải ảnh.
            const uncroppedLiveFrame = grabVideoFrame()
            let photoDataUrl = uncroppedLiveFrame
            if (photoDataUrl) {
                // Cắt crop theo đúng tỉ lệ chuẩn của ô layout (528x352, 544x726, 381x580)
                photoDataUrl = await cropImageToAspect(
                    photoDataUrl,
                    targetSlotDimensions.w,
                    targetSlotDimensions.h
                )
                setCameraFreezeFrame(photoDataUrl)
            }
            const photoPath = photoDataUrl || ''

            const fallbackRawDataUrl = uncroppedLiveFrame || photoPath

            const newPhoto: CapturedPhoto = {
                id: `photo_${timestamp}_${targetIndex + 1}`,
                rawPath: fallbackRawDataUrl,
                enhancedPath: fallbackRawDataUrl,
                compositedPath: photoPath,
                enhanceStatus: 'pending',
                timestamp,
            }

            // 3. Đẩy ảnh vào ô khung hình (Slot) NGAY LẬP TỨC (< 0.1s sau 0s)
            // Cập nhật slotsRef.current đồng bộ trước setSlots để tránh race condition với React 19 batching.
            const immediateSlots = [...slotsRef.current]
            immediateSlots[targetIndex] = newPhoto
            slotsRef.current = immediateSlots
            setSlots(immediateSlots)

            // Reset lại retake index sau khi chụp xong
            setRetakeSlotIndex(null)

            const isShotStillActive = () =>
                slotGenerationsRef.current[targetIndex] === shotGeneration &&
                !deletedPhotoIdsRef.current.has(newPhoto.id)

            const persistLiveViewFallback = async () => {
                const fallbackSource = uncroppedLiveFrame || photoDataUrl
                if (!fallbackSource || !fallbackSource.startsWith('data:image'))
                    return
                if (!isShotStillActive()) return
                const saved = await api.storage.savePhoto(
                    fallbackSource,
                    rawSavePath
                )
                if (!saved?.success || !saved?.data?.savedPath) return
                if (!isShotStillActive()) {
                    void api.storage.deleteFile(saved.data.savedPath)
                    return
                }
                const savedFileUrl = toFileUrl(saved.data.savedPath)
                const next = [...slotsRef.current]
                if (next[targetIndex]?.id === newPhoto.id) {
                    next[targetIndex] = {
                        ...next[targetIndex]!,
                        rawPath: saved.data.savedPath,
                        enhancedPath: fallbackSource || savedFileUrl,
                        compositedPath: photoDataUrl || savedFileUrl,
                    }
                    slotsRef.current = next
                    setSlots(next)
                }
            }

            // Chỉ lưu ảnh gốc khi chụp; chỉ chạy AI xử lý ảnh khi hoàn tất các ô và chuyển sang màn Frame + Filter.
            if (!isCanonDaemonActive && photoDataUrl && photoDataUrl.startsWith('data:image')) {
                pendingCapturesRef.current.add(newPhoto.id)
                persistLiveViewFallback()
                    .catch((err) => console.warn('Save photo error:', err))
                    .finally(() => {
                        pendingCapturesRef.current.delete(newPhoto.id)
                    })
            }

            // 6. PHƯƠNG ÁN 2: KÍCH HOẠT MÁY ẢNH CANON EOS THẬT (24MP FULL EXIF) - FOTOLISM 2.2 IDEMPOTENCY
            // CHỈ kích hoạt máy ảnh Canon khi Canon Daemon đang active (tránh treo giao diện khi dùng webcam)
            // Chạy hoàn toàn bất đồng bộ trong nền (Non-blocking), không cản trở luồng chụp và chuyển ô
            if (isCanonDaemonActive) {
                pendingCapturesRef.current.add(newPhoto.id)
                const captureId = `cap_${sessionId}_slot${targetIndex}_${Date.now()}`
                api.camera
                    .edsdkCapture({
                        captureId,
                        sessionId,
                        slotIndex: targetIndex,
                        savePath: rawSavePath,
                        shotIndex: targetIndex,
                    })
                    .then(async (res) => {
                        if (
                            res &&
                            res.success &&
                            res.data &&
                            res.data.savedPath
                        ) {
                            const canonData = res.data
                            if (!isShotStillActive()) {
                                void api.storage.deleteFile(canonData.savedPath)
                                return
                            }
                            console.log(
                                `[Method 2] Canon EOS 24MP captured: ${canonData.savedPath}`
                            )

                            const canonUrl =
                                canonData.dataUrl ||
                                toFileUrl(canonData.savedPath)

                            // Cập nhật slotsRef.current ĐỒNG BỘ trước khi finally xóa pendingCapturesRef,
                            // tránh React 19 batching khiến handleProceedPhotobooth đọc nhầm preview cũ của ô 4.
                            const next = [...slotsRef.current]
                            if (next[targetIndex]?.id === newPhoto.id) {
                                next[targetIndex] = {
                                    ...next[targetIndex]!,
                                    rawPath: canonData.savedPath,
                                    enhancedPath: canonUrl,
                                    compositedPath: canonUrl,
                                    enhanceStatus: 'pending',
                                }
                                slotsRef.current = next
                                setSlots(next)
                            }
                            setSnapshotFlyer((prev) =>
                                prev && prev.slotIndex === targetIndex
                                    ? {
                                          ...prev,
                                          photoUrl: canonUrl,
                                          isEdsdk: true,
                                      }
                                    : prev
                            )
                        } else {
                            console.warn(
                                '[Method 2] Canon returned unsuccessful, persisting LiveView backup:',
                                res?.error
                            )
                            await persistLiveViewFallback()
                        }
                    })
                    .catch(async (err) => {
                        console.warn(
                            '[Method 2] Canon hardware capture fallback to LiveView:',
                            err
                        )
                        await persistLiveViewFallback()
                    })
                    .finally(() => {
                        pendingCapturesRef.current.delete(newPhoto.id)
                    })
            }

            // Xóa khung đóng băng camera ngay sau hiệu ứng chớp flash dứt khoát (< 350ms)
            setTimeout(() => setCameraFreezeFrame(null), 350)
            setTimeout(() => setSnapshotFlyer(null), 850)
            setTimeout(() => setJustCapturedSlot(null), 1400)

        } catch (shootErr) {
            console.error('Error during photobooth shot:', shootErr)
        } finally {
            setCurrentCountdown(0)
            setIsCapturingShot(false)
        }
    }

    // Xóa ảnh ở ô slot k để chuẩn bị chụp lại (chỉ được xóa tối đa 2 ảnh trong dải ảnh chụp)
    function handleDeleteSlot(indexToDelete: number) {
        if (isCapturingShot) return
        const targetPhoto = slotsRef.current[indexToDelete]
        if (!targetPhoto) return

        const totalUsed = Object.values(slotDeleteCountsRef.current).reduce(
            (sum, count) => sum + count,
            0
        )
        if (totalUsed >= 2) return

        // Vô hiệu hóa các tác vụ chụp/AI đang chạy nền của thế hệ cũ ở ô này
        slotGenerationsRef.current[indexToDelete] =
            (slotGenerationsRef.current[indexToDelete] || 0) + 1
        deletedPhotoIdsRef.current.add(targetPhoto.id)
        const api = isBrowser ? mockApi : fotolismApi
        const otherActivePaths = new Set<string>()
        slotsRef.current.forEach((other, idx) => {
            if (idx === indexToDelete || !other) return
            const r = fromFileUrl(other.rawPath).toLowerCase()
            const e = fromFileUrl(other.enhancedPath).toLowerCase()
            if (r) otherActivePaths.add(r)
            if (e) otherActivePaths.add(e)
        })
        for (const candidate of [targetPhoto.rawPath, targetPhoto.enhancedPath]) {
            const diskPath = fromFileUrl(candidate)
            if (diskPath && !otherActivePaths.has(diskPath.toLowerCase())) {
                void api.storage.deleteFile(diskPath).catch(() => {})
            }
        }

        const currentCount = slotDeleteCountsRef.current[indexToDelete] || 0
        const nextCounts = {
            ...slotDeleteCountsRef.current,
            [indexToDelete]: currentCount + 1,
        }
        slotDeleteCountsRef.current = nextCounts
        setSlotDeleteCounts(nextCounts)

        const nextSlots = [...slotsRef.current]
        nextSlots[indexToDelete] = null
        slotsRef.current = nextSlots
        setSlots(nextSlots)
        setRetakeSlotIndex(indexToDelete)
    }

    // Khách hài lòng và bấm xác nhận tiếp tục sang bước chọn theme
    async function handleProceedPhotobooth(options?: {
        allowPartialOnTimeout?: boolean
    }) {
        if (isProceedingRef.current) return
        const allowPartial = Boolean(options?.allowPartialOnTimeout)
        const initialPhotos = slotsRef.current.filter(
            (s): s is CapturedPhoto => s !== null
        )
        if (!allowPartial && initialPhotos.length < totalShots) return

        isProceedingRef.current = true
        setIsAiProcessingBeforeTheme(true)
        setAiProgressText('Đang xử lý ảnh')
        setAiProcessingError(null)

        try {
            // Đợi nếu đang đếm ngược bắt khung hình hoặc tiến trình chụp/lưu nền chưa xong (tối đa 25s cho ảnh 24MP cuối)
            if (isCapturingShotRef.current || pendingCapturesRef.current.size > 0) {
                const waitDeadline = Date.now() + 25000
                await new Promise((resolve) => {
                    const interval = setInterval(() => {
                        const done =
                            (!isCapturingShotRef.current &&
                                pendingCapturesRef.current.size === 0) ||
                            Date.now() >= waitDeadline
                        if (done) {
                            clearInterval(interval)
                            resolve(true)
                        }
                    }, 100)
                })
            }
            await new Promise((resolve) => setTimeout(resolve, 150))

            const rootDir = fotolismRootDirRef.current
            const api = isBrowser ? mockApi : fotolismApi
            const workingSlots: Array<CapturedPhoto | null> = Array.from(
                { length: totalShots },
                (_, idx) => slotsRef.current[idx] ?? null
            )

            // Đảm bảo mỗi ô đã chụp đều có tệp RAW tồn tại thật trên đĩa (> 1KB)
            const ensureVerifiedRawPath = async (
                slot: CapturedPhoto,
                slotIdx: number
            ): Promise<string> => {
                const rawCandidate = fromFileUrl(slot.rawPath)
                if (rawCandidate) {
                    const check = await api.storage.verifyFile(rawCandidate)
                    if (check?.success && check?.data?.exists) {
                        return check.data.resolvedPath || rawCandidate
                    }
                }
                const backupDataUrl =
                    [slot.rawPath, slot.enhancedPath, slot.compositedPath].find((u) =>
                        Boolean(u && u.startsWith('data:image'))
                    ) || grabVideoFrame()
                if (backupDataUrl && backupDataUrl.startsWith('data:image')) {
                    const fallbackRawPath = `${rootDir}\\sessions\\${sessionId}\\raw\\${FILE_PREFIX_SHOT}_${slotIdx + 1}_${slot.timestamp || Date.now()}.jpg`
                    const saved = await api.storage.savePhoto(
                        backupDataUrl,
                        fallbackRawPath
                    )
                    if (saved?.success && saved?.data?.savedPath) {
                        return saved.data.savedPath
                    }
                }
                return ''
            }

            for (let i = 0; i < totalShots; i++) {
                const slot = workingSlots[i]
                if (!slot) continue
                const verifiedRaw = await ensureVerifiedRawPath(slot, i)
                if (verifiedRaw) {
                    workingSlots[i] = {
                        ...slot,
                        rawPath: verifiedRaw,
                    }
                } else {
                    workingSlots[i] = null
                }
            }

            // Khi hết giờ 3p30s hoặc còn ô chưa chụp: giữ nguyên vị trí các ô đã chụp,
            // chèn ảnh backup có logo Fotolism đúng tỉ lệ khung (2x6 4, 4x6 4, 4x6 9) vào mọi ô trống
            if (allowPartial) {
                const copyTs = Date.now()
                const { filledSlots, backupPlans } = planMissingSlotsWithBackup(
                    workingSlots,
                    selectedFrameSize,
                    totalShots,
                    copyTs
                )
                for (const plan of backupPlans) {
                    const destBackupPath = `${rootDir}\\sessions\\${sessionId}\\final\\fotolism_backup_${plan.slotIndex + 1}_${copyTs}.jpg`
                    try {
                        const savedBackup = await api.storage.saveBackupSlot(
                            plan.variant,
                            destBackupPath
                        )
                        if (savedBackup?.success && savedBackup?.data?.savedPath) {
                            const backupUrl = toFileUrl(savedBackup.data.savedPath)
                            filledSlots[plan.slotIndex] = {
                                ...plan.backupPhoto,
                                enhancedPath: backupUrl,
                                compositedPath: backupUrl,
                            }
                        }
                    } catch (backupErr) {
                        console.warn(
                            `Backup slot ${plan.slotIndex + 1} save fallback to static asset:`,
                            backupErr
                        )
                    }
                }
                for (let i = 0; i < totalShots; i++) {
                    workingSlots[i] = filledSlots[i]
                }
            }

            if (!allowPartial && workingSlots.some((s) => s === null)) {
                slotsRef.current = workingSlots
                setSlots([...workingSlots])
                return
            }

            // Đảm bảo 100% các ô đã chụp đều chạy AI Enhance sang `final/` (bỏ qua các ô backup logo)
            await Promise.all(
                workingSlots.map(async (slot, i) => {
                    if (!slot || slot.isBackup) return
                    const hasAiEnhance = isPhotoEnhanced(slot)
                    if (hasAiEnhance) {
                        const enhDisk = fromFileUrl(slot.enhancedPath)
                        if (enhDisk) {
                            const checkEnh = await api.storage.verifyFile(enhDisk)
                            if (checkEnh?.success && checkEnh?.data?.exists) {
                                return
                            }
                        }
                    }

                    const timestamp = slot.timestamp || Date.now()
                    const enhancedFileName = `fotolism_enhanced_${i + 1}_${timestamp}.jpg`
                    const enhancedSavePath = `${rootDir}\\sessions\\${sessionId}\\final\\${enhancedFileName}`
                    const rawDiskPath = fromFileUrl(slot.rawPath)

                    try {
                        if (rawDiskPath) {
                            const enhRes = await api.ai.enhance(
                                rawDiskPath,
                                50,
                                'white_pink_v2',
                                'natural',
                                enhancedSavePath
                            )
                            if (enhRes?.success && enhRes?.data?.enhancedPath) {
                                const checkEnh = await api.storage.verifyFile(
                                    enhRes.data.enhancedPath
                                )
                                if (checkEnh?.success && checkEnh?.data?.exists) {
                                    const enhUrl = toFileUrl(
                                        checkEnh.data.resolvedPath ||
                                            enhRes.data.enhancedPath
                                    )
                                    workingSlots[i] = {
                                        ...slot,
                                        rawPath: rawDiskPath,
                                        enhancedPath: enhUrl,
                                        compositedPath: enhUrl,
                                        enhanceStatus: 'processed',
                                    }
                                    return
                                }
                            } else {
                                console.warn(
                                    `[CaptureScreen] AI enhance returned unsuccessful for slot ${i + 1}:`,
                                    enhRes?.error || enhRes
                                )
                            }
                        }
                    } catch (enhErr) {
                        console.warn(`Fallback enhance for slot ${i + 1}:`, enhErr)
                    }

                    // Trước khi fallback về ảnh gốc, chờ ngắn 300ms (tránh Windows Defender/AV vừa khóa file)
                    // rồi kiểm tra xem file enhance đích đã được Python ghi hợp lệ ra final/ chưa
                    try {
                        await new Promise((r) => setTimeout(r, 300))
                        const diskCheck =
                            await api.storage.verifyFile(enhancedSavePath)
                        if (diskCheck?.success && diskCheck?.data?.exists) {
                            const recoveredUrl = toFileUrl(
                                diskCheck.data.resolvedPath || enhancedSavePath
                            )
                            workingSlots[i] = {
                                ...slot,
                                rawPath: rawDiskPath || slot.rawPath,
                                enhancedPath: recoveredUrl,
                                compositedPath: recoveredUrl,
                                enhanceStatus: 'processed',
                            }
                            return
                        }
                    } catch {}

                    // Fallback an toàn: lỗi AI không được làm mất ảnh — giữ nguyên ảnh gốc cho màn Frame & Print
                    if (rawDiskPath) {
                        const rawFallbackUrl = toFileUrl(rawDiskPath)
                        workingSlots[i] = {
                            ...slot,
                            rawPath: rawDiskPath,
                            enhancedPath: rawFallbackUrl,
                            compositedPath: rawFallbackUrl,
                            enhanceStatus: 'failed',
                        }
                    }
                })
            )

            slotsRef.current = workingSlots
            setSlots([...workingSlots])

            const chosenPhotos = workingSlots.filter(
                (s): s is CapturedPhoto => s !== null
            )

            if (chosenPhotos.length === 0) {
                setIsSessionActive(false)
                setScreen('select-theme')
                return
            }

            setSessionPhotos(chosenPhotos)

            // Đẩy các ảnh đơn lẻ đã xử lý AI vào thư mục final/ lên Cloud R2 trước khi sang Frame & Filter
            const targetSessionId = formatLocalSessionFolder(
                session?.pinCode || sessionId
            )
            const isPhotoboothTest = isTestSessionPin(
                session?.pinCode || targetSessionId
            )
            if (!isPhotoboothTest) {
                const shotFilesToPush = chosenPhotos
                    .map((p, idx) => {
                        const rawSrc = (p.enhancedPath || p.rawPath || '').trim()
                        if (!rawSrc || rawSrc.startsWith('data:image')) return null
                        return {
                            imageId: p.id || `shot_${idx + 1}`,
                            filePath: rawSrc,
                            isFinal: false,
                        }
                    })
                    .filter(
                        (
                            item
                        ): item is {
                            imageId: string
                            filePath: string
                            isFinal: boolean
                        } => item !== null
                    )

                if (shotFilesToPush.length > 0) {
                    void api.storage
                        .enqueueR2Session({
                            sessionId: targetSessionId,
                            customerName: session?.customerName || undefined,
                            sessionType: 'photobooth',
                            cmsUrl: cloudSyncService.getCmsUrl(),
                            files: shotFilesToPush,
                        })
                        .catch((err) =>
                            console.warn(
                                '[CaptureScreen] Early R2 shot upload warning:',
                                err
                            )
                        )
                }
            }

            setIsSessionActive(false)
            setScreen('select-theme')
        } finally {
            setIsAiProcessingBeforeTheme(false)
            isProceedingRef.current = false
        }
    }

    proceedPhotoboothRef.current = handleProceedPhotobooth

    useEffect(() => {
        if (isSelfboothMode) return
        const onTimeout = () => {
            void proceedPhotoboothRef.current?.({ allowPartialOnTimeout: true })
        }
        window.addEventListener('fotolism:photobooth-capture-timeout', onTimeout)
        return () =>
            window.removeEventListener(
                'fotolism:photobooth-capture-timeout',
                onTimeout
            )
    }, [isSelfboothMode])

    // ══════════════════════════════════════════════════════════════════════════════
    // XỬ LÝ CHẾ ĐỘ SELFBOOTH (Chụp tự do không giới hạn thời gian & Chọn ảnh)
    // ══════════════════════════════════════════════════════════════════════════════

    // Bấm chụp 1 ảnh trong phiên Selfbooth (chụp tự do liên tục bằng remote hoặc nút bấm)
    async function handleTakeSelfboothShot() {
        if (isCapturingShot || isFlashCoolingDown) return
        if (!isSelfboothRunning) {
            setIsSelfboothRunning(true)
            setIsSessionActive(true)
        }

        setIsCapturingShot(true)
        setIsFlashCoolingDown(true)

        try {
            const capturedSessionId = sessionId
            const timestamp = Date.now()
            const photoNum = selfboothLibrary.length + 1
            ensureSelfboothPrefetched(photoNum)
            const rootDir = fotolismRootDirRef.current
            const rawFileName = `${FILE_PREFIX_SELF}_${photoNum}_${timestamp}.jpg`
            const rawSavePath = `${rootDir}\\sessions\\${capturedSessionId}\\raw\\${rawFileName}`
            const enhancedFileName = `fotolism_enhanced_self_${photoNum}_${timestamp}.jpg`
            const enhancedSavePath = `${rootDir}\\sessions\\${capturedSessionId}\\final\\${enhancedFileName}`
            const selfApi = isBrowser ? mockApi : fotolismApi
            const targetSessionId = formatLocalSessionFolder(
                session?.pinCode || sessionId
            )

            const pushSelfboothPhotoToR2 = (
                imageId: string,
                slotNum: number,
                localPath: string
            ) => {
                if (!localPath || localPath.startsWith('data:image')) return
                if (enqueuedSelfboothIdsRef.current.has(imageId)) return
                enqueuedSelfboothIdsRef.current.add(imageId)
                void selfApi.storage
                    .enqueueR2Single({
                        sessionId: targetSessionId,
                        customerName: session?.customerName || undefined,
                        sessionType: 'selfbooth',
                        cmsUrl: cloudSyncService.getCmsUrl(),
                        imageId,
                        filePath: localPath,
                        targetFileName: `fotolism_enhanced_self_${slotNum}.jpg`,
                        isFinal: false,
                    })
                    .catch((err) =>
                        console.warn(
                            `[Selfbooth R2] Enqueue photo ${slotNum} warning:`,
                            err
                        )
                    )
            }

            // ── BỎ HOÀN TOÀN COUNTDOWN: BẮT ẢNH TỨC THÌ (< 50ms) ──────────────
            setCurrentCountdown(0)

            // ── BẮT ẢNH TỨC THÌ TỪ LUỒNG MÁY ẢNH CANON SELFBOOTH ──────────────
            if (!isCanonDaemonActive) {
                playCameraShutterSound()
            }
            setCurrentCountdown(0)
            setShowFlash(true)
            setTimeout(() => setShowFlash(false), 450)
            setIsFlashCoolingDown(true)
            setTimeout(
                () => setIsFlashCoolingDown(false),
                SELFBOOTH_FLASH_RECYCLE_MS
            )

            let photoDataUrl = grabVideoFrame()
            if (photoDataUrl) {
                setCameraFreezeFrame(photoDataUrl)
            }
            const photoPath =
                photoDataUrl || `selfbooth_${timestamp}_${photoNum}.jpg`

            // Giai đoạn 1 (< 1s): Tạo bản xem trước tỷ lệ dọc 3:4 (3 ngang, 4 dọc) ngay lập tức, không chờ AI
            let fastPreviewUrl = photoPath
            if (photoDataUrl && photoDataUrl.startsWith('data:image')) {
                try {
                    fastPreviewUrl = await cropImageToAspect(photoDataUrl, 3, 4)
                } catch {
                    fastPreviewUrl = photoDataUrl
                }
            }

            if (activeSessionIdRef.current !== capturedSessionId) return

            const newPhoto: CapturedPhoto = {
                id: `selfbooth_${timestamp}_${photoNum}`,
                rawPath: photoPath,
                enhancedPath: fastPreviewUrl,
                compositedPath: fastPreviewUrl,
                enhanceStatus: 'pending',
                timestamp,
            }

            const appendedLib = [...selfboothLibraryRef.current, newPhoto]
            selfboothLibraryRef.current = appendedLib
            setSelfboothLibrary(appendedLib)

            // Khi dùng Canon, preview chỉ hiển thị; chỉ ảnh cảm biến được lưu và enhance.
            if (!isCanonDaemonActive && photoDataUrl && photoDataUrl.startsWith('data:image')) {
                pendingCapturesRef.current.add(newPhoto.id)
                selfApi.storage
                    .savePhoto(photoDataUrl, rawSavePath)
                    .then((saved) => {
                        if (!saved.success) throw new Error(saved.error || 'Không thể lưu ảnh gốc')
                        return selfApi.ai
                            .enhance(
                                rawSavePath,
                                50,
                                'white_pink_v2',
                                selectedFilter?.id || 'normal',
                                enhancedSavePath,
                                '3:4'
                            )
                            .then((enhRes) => {
                                if (
                                    enhRes &&
                                    enhRes.success &&
                                    enhRes.data &&
                                    enhRes.data.enhancedPath
                                ) {
                                    const enhUrl = `file:///${enhRes.data.enhancedPath.replace(/\\/g, '/').replace(/^\/+/, '')}`
                                    if (activeSessionIdRef.current !== capturedSessionId) {
                                return
                            }

                                    const nextLib: CapturedPhoto[] =
                                        selfboothLibraryRef.current.map((p) =>
                                            p.id === newPhoto.id
                                                ? {
                                                      ...p,
                                                      rawPath: rawSavePath,
                                                      enhancedPath: enhUrl,
                                                      compositedPath: enhUrl,
                                                      enhanceStatus: 'processed',
                                                  }
                                                : p
                                        )
                                    selfboothLibraryRef.current = nextLib
                                    setSelfboothLibrary(nextLib)
                                    pushSelfboothPhotoToR2(
                                        newPhoto.id,
                                        photoNum,
                                        enhRes.data.enhancedPath
                                    )
                                } else {
                                    pushSelfboothPhotoToR2(
                                        newPhoto.id,
                                        photoNum,
                                        rawSavePath
                                    )
                                }
                            })
                            .catch((err) => {
                                console.warn(
                                    'AI enhance selfbooth webcam shot error:',
                                    err
                                )
                                pushSelfboothPhotoToR2(
                                    newPhoto.id,
                                    photoNum,
                                    rawSavePath
                                )
                            })
                    })
                    .catch((err) =>
                        console.warn('Save selfbooth photo error:', err)
                    )
                    .finally(() => {
                        pendingCapturesRef.current.delete(newPhoto.id)
                    })
            }

            // PHƯƠNG ÁN 2 cho Selfbooth: Chụp ảnh thật từ cảm biến máy ảnh Canon (Fotolism 2.2 Idempotency)
            // CHỈ kích hoạt máy ảnh Canon khi Canon Daemon đang active (tránh đứng màn hình khi dùng webcam)
            if (isCanonDaemonActive) {
                pendingCapturesRef.current.add(newPhoto.id)
                const captureId = `cap_${sessionId}_self${photoNum}_${Date.now()}`
                selfApi.camera
                    .edsdkCapture({
                        captureId,
                        sessionId,
                        slotIndex: photoNum,
                        savePath: rawSavePath,
                        shotIndex: photoNum,
                    })
                    .then(async (res) => {
                        if (
                            res &&
                            res.success &&
                            res.data &&
                            res.data.savedPath
                        ) {
                            const canonData = res.data
                            console.log(
                                `[Method 2 Selfbooth] Canon 24MP captured: ${canonData.savedPath}`
                            )
                            let enhancementSucceeded = false
                            let finalPhotoUrl =
                                canonData.dataUrl || canonData.savedPath

                            // ── Chạy Python AI Service (White Pink + Filter) trên ảnh 24MP lưu vào final (cắt tâm 3:4 khớp Live View) ──
                            try {
                                const enhanceRes = await selfApi.ai.enhance(
                                    canonData.savedPath,
                                    50,
                                    'white_pink_v2',
                                    selectedFilter?.id || 'normal',
                                    enhancedSavePath,
                                    '3:4'
                                )
                                if (
                                    enhanceRes &&
                                    enhanceRes.success &&
                                    enhanceRes.data &&
                                    enhanceRes.data.enhancedPath
                                ) {
                                    enhancementSucceeded = true
                                    finalPhotoUrl = `file:///${enhanceRes.data.enhancedPath.replace(/\\/g, '/').replace(/^\/+/, '')}`
                                    console.log(
                                        `[Selfbooth AI] White Pink applied: ${enhanceRes.data.enhancedPath}`
                                    )
                                }
                            } catch (aiErr) {
                                console.warn(
                                    '[Selfbooth AI] Python enhance fallback:',
                                    aiErr
                                )
                            }

                            if (activeSessionIdRef.current !== capturedSessionId) {
                                return
                            }

                            const nextLib: CapturedPhoto[] =
                                selfboothLibraryRef.current.map((p) =>
                                    p.id === newPhoto.id
                                        ? {
                                              ...p,
                                              rawPath: canonData.savedPath,
                                              enhancedPath: finalPhotoUrl,
                                              compositedPath: finalPhotoUrl,
                                              enhanceStatus: enhancementSucceeded
                                                  ? 'processed'
                                                  : 'failed',
                                          }
                                        : p
                                )
                            selfboothLibraryRef.current = nextLib
                            setSelfboothLibrary(nextLib)
                            pushSelfboothPhotoToR2(
                                newPhoto.id,
                                photoNum,
                                finalPhotoUrl
                            )
                        }
                    })
                    .catch((err) =>
                        console.warn(
                            '[Method 2] Selfbooth Canon capture fallback:',
                            err
                        )
                    )
                    .finally(() => {
                        pendingCapturesRef.current.delete(newPhoto.id)
                    })
            }

            // Giữ khung đóng băng xem lại ảnh vừa chụp trong 1.5s (Instant Review) trước khi mở lại Live View
            setTimeout(() => setCameraFreezeFrame(null), 1500)

            // Hiệu ứng bay lên ngay lập tức (< 0.4s)
            setSnapshotFlyer({
                photoUrl: photoPath,
                slotIndex: 0,
                isEdsdk: false,
            })
            setTimeout(() => setSnapshotFlyer(null), 800)

            // Khóa nhận lệnh trong đúng 2.5s để đèn Flash Studio hồi tụ điện, Canon R100 phơi sáng và truyền ảnh an toàn
            await new Promise((r) => setTimeout(r, SELFBOOTH_FLASH_RECYCLE_MS))
        } catch (shootErr) {
            console.error('Error during selfbooth shot:', shootErr)
        } finally {
            setCurrentCountdown(0)
            setIsCapturingShot(false)
            setIsFlashCoolingDown(false)
            setCameraFreezeFrame(null)
        }
    }

    // Kết thúc phiên chụp Selfbooth: Lưu toàn bộ ảnh và chuyển thẳng sang màn hình quét QR lấy ảnh
    async function handleFinishSelfboothToReview() {
        if (isProceedingRef.current) return
        isProceedingRef.current = true
        setIsSelfboothRunning(false)

        try {
        // Nếu khách chưa kịp chụp ảnh nào trước khi hết giờ, tự động bắt 1 ảnh từ camera để không bị rỗng
        let finalPhotos = [...selfboothLibraryRef.current]
        if (finalPhotos.length === 0) {
            const snap = grabVideoFrame()
            if (snap) {
                const dummy: CapturedPhoto = {
                    id: `selfbooth_${Date.now()}_1`,
                    rawPath: snap,
                    enhancedPath: snap,
                    compositedPath: snap,
                    timestamp: Date.now(),
                }
                finalPhotos = [dummy]
                selfboothLibraryRef.current = finalPhotos
                setSelfboothLibrary(finalPhotos)
            }
        }

        setIsAiProcessingBeforeTheme(true)
        setAiProgressText('Đang xử lý ảnh')
        setAiProcessingError(null)

        // Đợi toàn bộ ảnh hoàn tất lưu và xử lý AI trong nền nếu đang chụp (tối đa 25s tránh treo vĩnh viễn)
        if (pendingCapturesRef.current.size > 0) {
            const waitDeadline = Date.now() + 25000
            await new Promise((resolve) => {
                const interval = setInterval(() => {
                    if (
                        pendingCapturesRef.current.size === 0 ||
                        Date.now() >= waitDeadline
                    ) {
                        clearInterval(interval)
                        resolve(true)
                    }
                }, 100)
            })
        }

        // Đọc lại ảnh sau khi Canon/AI hoàn tất, tránh enhance lại preview từ snapshot cũ.
        finalPhotos = [...selfboothLibraryRef.current]

        // Đảm bảo 100% kho ảnh Selfbooth đã có ảnh AI Enhance vào thư mục final (chạy song song đồng thời)
        const selfApi = isBrowser ? mockApi : fotolismApi
        const rootDir = fotolismRootDirRef.current
        await Promise.all(
            finalPhotos.map(async (p, idx) => {
                const hasEnhance = isPhotoEnhanced(p)
                if (!hasEnhance) {
                    const timestamp = p.timestamp || Date.now()
                    const photoNum = idx + 1
                    const enhancedFileName = `fotolism_enhanced_self_${photoNum}_${timestamp}.jpg`
                    const enhancedSavePath = `${rootDir}\\sessions\\${sessionId}\\final\\${enhancedFileName}`
                    let rawP = p.rawPath
                    if (rawP && rawP.startsWith('data:image')) {
                        const rawFileName = `${FILE_PREFIX_SELF}_${photoNum}_${timestamp}.jpg`
                        const rawSavePath = `${rootDir}\\sessions\\${sessionId}\\raw\\${rawFileName}`
                        await selfApi.storage.savePhoto(rawP, rawSavePath)
                        rawP = rawSavePath
                    }
                    if (rawP && !rawP.startsWith('data:image')) {
                        try {
                            const enhRes = await selfApi.ai.enhance(
                                rawP,
                                50,
                                'white_pink_v2',
                                selectedFilter?.id || 'normal',
                                enhancedSavePath,
                                '3:4'
                            )
                            if (enhRes?.success && enhRes?.data?.enhancedPath) {
                                const enhUrl = `file:///${enhRes.data.enhancedPath.replace(/\\/g, '/').replace(/^\/+/, '')}`
                                finalPhotos[idx] = {
                                    ...p,
                                    rawPath: rawP,
                                    enhancedPath: enhUrl,
                                    compositedPath: enhUrl,
                                    enhanceStatus: 'processed',
                                }
                            } else {
                                const fallbackUrl = p.enhancedPath?.startsWith('data:image')
                                    ? p.enhancedPath
                                    : `file:///${rawP.replace(/\\/g, '/').replace(/^\/+/, '')}`
                                finalPhotos[idx] = {
                                    ...p,
                                    rawPath: rawP,
                                    enhancedPath: fallbackUrl,
                                    compositedPath: fallbackUrl,
                                }
                            }
                        } catch (e) {
                            console.warn(
                                `Fallback enhance selfbooth photo ${idx + 1}:`,
                                e
                            )
                            const fallbackUrl = p.enhancedPath?.startsWith('data:image')
                                ? p.enhancedPath
                                : `file:///${rawP.replace(/\\/g, '/').replace(/^\/+/, '')}`
                            finalPhotos[idx] = {
                                ...p,
                                rawPath: rawP,
                                enhancedPath: fallbackUrl,
                                compositedPath: fallbackUrl,
                            }
                        }
                    }
                }
            })
        )
        selfboothLibraryRef.current = finalPhotos
        setSelfboothLibrary(finalPhotos)

        // Đẩy bổ sung lên R2 những tấm chưa kịp đưa vào hàng đợi trong lúc chụp
        const targetSessionId = formatLocalSessionFolder(
            session?.pinCode || sessionId
        )
        finalPhotos.forEach((p, idx) => {
            const photoNum = idx + 1
            const fileToPush = (p.enhancedPath || p.rawPath || '').trim()
            if (
                fileToPush &&
                !fileToPush.startsWith('data:image') &&
                !enqueuedSelfboothIdsRef.current.has(p.id)
            ) {
                enqueuedSelfboothIdsRef.current.add(p.id)
                void selfApi.storage
                    .enqueueR2Single({
                        sessionId: targetSessionId,
                        customerName: session?.customerName || undefined,
                        sessionType: 'selfbooth',
                        cmsUrl: cloudSyncService.getCmsUrl(),
                        imageId: p.id,
                        filePath: fileToPush,
                        targetFileName: `fotolism_enhanced_self_${photoNum}.jpg`,
                        isFinal: false,
                    })
                    .catch((err) =>
                        console.warn(
                            `[Selfbooth R2] Finish enqueue photo ${photoNum} warning:`,
                            err
                        )
                    )
            }
        })

        setIsAiProcessingBeforeTheme(false)

        // 1. Lưu toàn bộ ảnh khách đã chụp vào session store
        setSessionPhotos(finalPhotos)
        setIsSessionActive(false)

        // Selfbooth Flow: Bỏ màn chọn ảnh ghép frame, chuyển thẳng sang màn processing đẩy ảnh và QR
        setScreen('processing')
        } finally {
            isProceedingRef.current = false
        }
    }

    useEffect(() => {
        finishSelfboothRef.current = handleFinishSelfboothToReview
    })

    // Hủy buổi chụp và làm mới (chỉ áp dụng cho Photobooth; Selfbooth không cho phép reset/chụp lại)
    function handleResetShootSession() {
        if (isSelfboothMode) return
        if (sessionResetCount >= 1) return
        const resetApi = isBrowser ? mockApi : fotolismApi
        slotsRef.current.forEach((slot, idx) => {
            slotGenerationsRef.current[idx] =
                (slotGenerationsRef.current[idx] || 0) + 1
            if (!slot) return
            deletedPhotoIdsRef.current.add(slot.id)
            for (const p of [slot.rawPath, slot.enhancedPath]) {
                const diskPath = fromFileUrl(p)
                if (diskPath) {
                    void resetApi.storage.deleteFile(diskPath).catch(() => {})
                }
            }
        })
        const emptySlots = Array(totalShots).fill(null)
        slotsRef.current = emptySlots
        setSessionResetCount((c) => c + 1)
        setIsSessionActive(false)
        setIsCapturingShot(false)
        setIsSelfboothRunning(false)
        setSlots(emptySlots)
        setRetakeSlotIndex(null)
        slotDeleteCountsRef.current = {}
        setSlotDeleteCounts({})
        selfboothLibraryRef.current = []
        setSelfboothLibrary([])
        setSelfboothSecondsLeft(totalDuration)
        setShowFinishConfirm(false)
    }

    const aiProcessingModal = (isAiProcessingBeforeTheme || aiProcessingError) ? (
        <BouncingStarLoadingModal
            message={
                aiProgressText
                    ? aiProgressText.endsWith('...')
                        ? aiProgressText
                        : `${aiProgressText}...`
                    : 'Đang xử lý ảnh...'
            }
            errorMessage={aiProcessingError}
            onRetry={
                aiProcessingError
                    ? () =>
                          void (isSelfboothMode
                              ? handleFinishSelfboothToReview()
                              : handleProceedPhotobooth())
                    : undefined
            }
        />
    ) : null

    if (!isSelfboothMode) return (
        <>
            <ConnectedReferenceView screen="camera-booth"
                onNavigate={() => {}}
                values={{ capturedPhotos: slots.map(photo => photo?.compositedPath || photo?.enhancedPath || photo?.rawPath || null), countdownSetting: countdownSeconds, activeCountdown: isCapturingShot ? currentCountdown : null, isFlashing: showFlash, isProcessing: isAiProcessingBeforeTheme, remainingDeletes: Math.max(0, 2 - totalDeletedPhotos) }}
                changes={{ countdownSetting: (value) => { if (!isSessionActive && !slots.some(Boolean)) setCountdownSeconds(Number(value)); } }}
                onCapture={(index) => {
                    if (showCaptureGuide || isCapturingShot || isFlashCoolingDown || isAiProcessingBeforeTheme) return;
                    if (index !== undefined) {
                        if (slots[index]) handleDeleteSlot(index);
                        else setRetakeSlotIndex(index);
                        return;
                    }
                    if (slots.every(Boolean)) void handleProceedPhotobooth();
                    else void handleTakePhotoboothShot();
                }}
                status={!hasCamera && !isAiProcessingBeforeTheme && !aiProcessingError ? 'Đang kết nối máy ảnh…' : undefined}
                camera={hasCamera ? <>
                                        <BeautyCameraView
                                            ref={beautyCameraRef}
                                            stream={
                                                isCanonDaemonActive
                                                    ? null
                                                    : activeMediaStream
                                            }
                                            mjpegUrl={
                                                isCanonDaemonActive &&
                                                Boolean(CANON_DAEMON_BASE_URL) &&
                                                !(
                                                    typeof window !== 'undefined' &&
                                                    window.location.search.includes(
                                                        'noLiveStream=1'
                                                    )
                                                )
                                                    ? `${CANON_DAEMON_BASE_URL}/liveview`
                                                    : undefined
                                            }
                                            mirrorCamera={mirrorCamera}
                                            beautyEnabled={beautyEnabled}
                                            skinSmoothing={skinSmoothing}
                                            skinToneEvenness={skinToneEvenness}
                                            vLine={vLine}
                                            bigEyes={bigEyes}
                                            blush={blush}
                                            slimFace={slimFace}
                                            whiteningTone={whiteningTone}
                                            rosyTone={rosyTone}
                                            glowClarity={glowClarity}
                                            brightnessAdjust={brightnessAdjust}
                                            contrastAdjust={contrastAdjust}
                                            saturationAdjust={saturationAdjust}
                                            style={{
                                                filter:
                                                    selectedFilter?.cssFilter &&
                                                    selectedFilter.cssFilter !== 'none'
                                                        ? selectedFilter.cssFilter
                                                        : undefined,
                                            }}
                                            className="camera-preview-element"
                                        />
                                        <CaptureAspectGuide
                                            guideBoxStyle={guideBoxStyle}
                                        />
                </> : null}
            />
            {showCaptureGuide && (
                <PhotoboothCaptureGuideModal
                    onStart={handleDismissCaptureGuide}
                />
            )}
            {aiProcessingModal}
        </>
    )

    const activeSelfboothPreviewPhoto =
        (selectedSelfboothPreviewId
            ? selfboothLibrary.find((p) => p.id === selectedSelfboothPreviewId)
            : null) ||
        (selfboothLibrary.length > 0
            ? selfboothLibrary[selfboothLibrary.length - 1]
            : null)
    const activeSelfboothPreviewIndex = activeSelfboothPreviewPhoto
        ? selfboothLibrary.findIndex(
              (p) => p.id === activeSelfboothPreviewPhoto.id
          )
        : -1
    const selfboothStudioToggles = (
        <div className="selfbooth-studio-toggles">
            <button
                type="button"
                className={`selfbooth-tool-pill ${showSelfboothGrid ? 'active' : ''}`}
                onClick={() => setShowSelfboothGrid((prev) => !prev)}
            >
                <Grid3x3 size={18} strokeWidth={2} />
                <span>Lưới 3×3</span>
            </button>
            <button
                type="button"
                className={`selfbooth-tool-pill ${ringLightEnabled ? 'active' : ''}`}
                onClick={() => setRingLightEnabled(!ringLightEnabled)}
            >
                <Sun size={18} strokeWidth={2} />
                <span>Đèn viền</span>
            </button>
        </div>
    )

    return (
        <div
            className={`capture-screen-pastel ${isSelfboothMode ? 'selfbooth-mode-screen' : ''}`}
            id="capture-screen"
        >
            {/* Screen Flash Animation */}
            {showFlash && <div className="screen-flash" />}

            {/* Focus Dim Backdrop: Làm tối xung quanh khi đang chụp photobooth */}
            {isSessionActive && !isSelfboothMode && (
                <div className="focus-dim-backdrop" />
            )}

            {/* ── Top Bar: Chỉ hiển thị riêng cho Photobooth (Selfbooth dùng HUD nổi trên góc Live View để tối ưu 100vh) ── */}
            {!isSelfboothMode && (
                <header className="capture-top-bar">
                    <div className="capture-top-left">
                        <div className="countdown-capsule-group">
                            {[8, 5].map((sec) => {
                                const isLocked =
                                    isSessionActive ||
                                    slots.some(Boolean) ||
                                    isCapturingShot ||
                                    isFlashCoolingDown
                                return (
                                    <button
                                        key={sec}
                                        className={`countdown-pill ${countdownSeconds === sec ? 'active' : ''} ${isLocked ? 'locked-disabled' : ''}`}
                                        onClick={() =>
                                            !isLocked &&
                                            setCountdownSeconds(sec)
                                        }
                                        disabled={isLocked}
                                        title={
                                            isLocked
                                                ? 'Đã bắt đầu chụp, không thể thay đổi số giây'
                                                : `Thời gian đếm ngược ${sec} giây`
                                        }
                                    >
                                        <span>{sec}s</span>
                                    </button>
                                )
                            })}
                        </div>
                    </div>

                    <div className="top-utility-actions" />
                </header>
            )}

            {/* ── Main Stage Area: 1/12 Dock + 9/12 Live View + 2/12 Vertical Slots (hoặc 3 tầng dọc trong Selfbooth) ── */}
            <div
                className={`capture-main-stage ${isSelfboothMode ? 'selfbooth-stage' : ''}`}
            >
                {/* ── CỘT 1/12: Bộ lọc màu nhanh (Chỉ hiển thị trong Photobooth) ── */}
                {!isSelfboothMode && (
                    <aside
                        className={`dock-grid-col-1 left-sidebar-dock ${isSessionActive || slots.some(Boolean) || isCapturingShot ? 'locked-dimmed' : ''}`}
                    >
                        <button
                            className={`dock-btn ${activeFlyout === 'filter' ? 'active' : ''}`}
                            onClick={() => {
                                if (
                                    isSessionActive ||
                                    slots.some(Boolean) ||
                                    isCapturingShot
                                )
                                    return
                                setActiveFlyout(
                                    activeFlyout === 'filter' ? null : 'filter'
                                )
                            }}
                            disabled={
                                isSessionActive ||
                                slots.some(Boolean) ||
                                isCapturingShot
                            }
                            title="Bộ lọc màu ảnh"
                            aria-label="Bộ lọc màu"
                        >
                            <Palette size={28} strokeWidth={1.8} />
                        </button>
                    </aside>
                )}

                {/* ── Flyout Panel 1: Bộ Lọc Màu (Color Filter) ── */}
                {activeFlyout === 'filter' && (
                    <div className="flyout-panel animate-pop">
                        <div className="flyout-header">
                            <span className="flyout-title">Bộ Lọc Màu</span>
                            <button
                                className="flyout-close-btn"
                                onClick={() => setActiveFlyout(null)}
                            >
                                ✕
                            </button>
                        </div>

                        <div className="flyout-content">
                            <div className="filter-presets-container">
                                <div className="filter-presets-list">
                                    {(isSelfboothMode
                                        ? SELFBOOTH_FILTERS
                                        : COLOR_FILTERS
                                    ).map((filter) => {
                                        const isSelected =
                                            selectedFilter?.id === filter.id
                                        return (
                                            <button
                                                key={filter.id}
                                                className={`filter-preset-card ${isSelected ? 'active' : ''}`}
                                                onClick={() =>
                                                    selectFilter(filter)
                                                }
                                            >
                                                <div
                                                    className="filter-preview-chip"
                                                    style={{
                                                        background:
                                                            filter.previewColor,
                                                        border:
                                                            filter.id ===
                                                            'normal'
                                                                ? '1.5px solid #E6D9CF'
                                                                : 'none',
                                                    }}
                                                />
                                                <div className="filter-card-info">
                                                    <span className="filter-card-name">
                                                        {filter.name}
                                                    </span>
                                                </div>
                                                {isSelected && (
                                                    <span className="filter-card-check">
                                                        ✓
                                                    </span>
                                                )}
                                            </button>
                                        )
                                    })}
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* ── PHẦN 1 (TRÊN): LIVE VIEW TỈ LỆ 2:3 (1080x1620) TRONG SELFBOOTH HOẶC CỘT 9/12 PHOTOBOOTH ── */}
                <div
                    className={
                        isSelfboothMode
                            ? 'liveview-selfbooth-full selfbooth-liveview-section'
                            : 'liveview-grid-col-9'
                    }
                >
                    {isSelfboothMode && (
                        <div className="selfbooth-floating-hud">
                            <div
                                className={`selfbooth-elapsed-timer-badge ${selfboothSecondsLeft < 30 ? 'warning' : ''}`}
                            >
                                <Clock
                                    size={17}
                                    className={
                                        selfboothSecondsLeft < 30
                                            ? 'pulse-warning'
                                            : ''
                                    }
                                />
                                <span className="selfbooth-timer-digits">
                                    {formatElapsedTime(selfboothSecondsLeft)}
                                </span>
                            </div>

                            <button
                                className={`btn-selfbooth-finish-main ${isCapturingShot || isFlashCoolingDown ? 'is-disabled' : ''}`}
                                disabled={isCapturingShot || isFlashCoolingDown}
                                onClick={(e) => {
                                    e.stopPropagation()
                                    if (isCapturingShot || isFlashCoolingDown)
                                        return
                                    setShowFinishConfirm(true)
                                }}
                                id="selfbooth-finish-button"
                            >
                                <span>
                                    {selfboothLibrary.length > 0
                                        ? `Kết thúc (${selfboothLibrary.length})`
                                        : 'Kết thúc'}
                                </span>
                            </button>
                        </div>
                    )}

                    <div
                        className={`camera-viewfinder-wrapper ${isSessionActive && !isPhotoboothFull ? 'shooting-focus' : ''} ${
                            isSelfboothMode
                                ? isFlashCoolingDown
                                    ? 'selfbooth-cooling-down'
                                    : 'selfbooth-clickable'
                                : ''
                        }`}
                        onClick={() => {
                            if (
                                isSelfboothMode &&
                                !isCapturingShot &&
                                !isFlashCoolingDown
                            ) {
                                handleTakeSelfboothShot()
                            }
                        }}
                    >
                        {hasCamera ? (
                            <>
                                <BeautyCameraView
                                    ref={beautyCameraRef}
                                    stream={
                                        isCanonDaemonActive
                                            ? null
                                            : activeMediaStream
                                    }
                                    mjpegUrl={
                                        isCanonDaemonActive &&
                                        Boolean(CANON_DAEMON_BASE_URL) &&
                                        !(
                                            typeof window !== 'undefined' &&
                                            window.location.search.includes(
                                                'noLiveStream=1'
                                            )
                                        )
                                            ? `${CANON_DAEMON_BASE_URL}/liveview`
                                            : undefined
                                    }
                                    mirrorCamera={mirrorCamera}
                                    beautyEnabled={beautyEnabled}
                                    skinSmoothing={skinSmoothing}
                                    skinToneEvenness={skinToneEvenness}
                                    vLine={vLine}
                                    bigEyes={bigEyes}
                                    blush={blush}
                                    slimFace={slimFace}
                                    whiteningTone={whiteningTone}
                                    rosyTone={rosyTone}
                                    glowClarity={glowClarity}
                                    brightnessAdjust={brightnessAdjust}
                                    contrastAdjust={contrastAdjust}
                                    saturationAdjust={saturationAdjust}
                                    style={{
                                        filter:
                                            selectedFilter?.cssFilter &&
                                            selectedFilter.cssFilter !== 'none'
                                                ? selectedFilter.cssFilter
                                                : undefined,
                                    }}
                                    className="camera-preview-element"
                                />
                                {/* Lưới 3x3 (Rule of Thirds) hỗ trợ căn khung trong Selfbooth */}
                                {isSelfboothMode && showSelfboothGrid && (
                                    <div
                                        className="selfbooth-grid-3x3"
                                        aria-hidden="true"
                                    >
                                        <span className="grid-line-v v1" />
                                        <span className="grid-line-v v2" />
                                        <span className="grid-line-h h1" />
                                        <span className="grid-line-h h2" />
                                    </div>
                                )}
                                {cameraFreezeFrame && (
                                    <img
                                        src={cameraFreezeFrame}
                                        alt="Capture Freeze"
                                        style={{
                                            position: 'absolute',
                                            inset: 0,
                                            width: '100%',
                                            height: '100%',
                                            objectFit: 'cover',
                                            zIndex: 2,
                                            pointerEvents: 'none',
                                        }}
                                    />
                                )}
                                {selectedFilter?.id === 'retro_90s' && (
                                    <div
                                        className="retro-film-grain-overlay"
                                        style={{ zIndex: 3 }}
                                    />
                                )}
                                {selectedFilter?.id === 'snow' && (
                                    <img
                                        src={resolveAssetUrl('/filters/snow-overlay.png')}
                                        alt=""
                                        aria-hidden="true"
                                        style={{
                                            position: 'absolute',
                                            inset: 0,
                                            width: '100%',
                                            height: '100%',
                                            objectFit: 'cover',
                                            pointerEvents: 'none',
                                            zIndex: 3,
                                        }}
                                    />
                                )}
                                {/* Thẻ video nguồn dự phòng cấp thấp luôn phát stream camera */}
                                <video
                                    ref={videoRef}
                                    playsInline
                                    muted
                                    autoPlay
                                    style={{
                                        position: 'absolute',
                                        top: 0,
                                        left: 0,
                                        width: 1,
                                        height: 1,
                                        opacity: 0.01,
                                        pointerEvents: 'none',
                                        zIndex: -999,
                                    }}
                                />
                            </>
                        ) : (
                            <div className="camera-connecting-wrapper">
                                <Loader2
                                    size={46}
                                    className="camera-connecting-spin"
                                    strokeWidth={2.4}
                                />
                                <p className="camera-connecting-text">
                                    Đang kết nối
                                </p>
                            </div>
                        )}

                        {/* Ring Light Overlay effect */}
                        {ringLightEnabled && (
                            <div
                                className="ring-light-overlay"
                                style={{
                                    borderWidth: `${Math.round(16 + (ringLightLevel / 100) * 20)}px`,
                                    opacity: ringLightLevel / 100,
                                }}
                            />
                        )}

                        {/* ── Khung Giới Hạn Tỉ Lệ Chuẩn (Safe Area Viewfinder Guide) cho khách đứng đúng khuôn hình (Chỉ dùng cho Photobooth) ── */}
                        {!isSelfboothMode && (
                            <CaptureAspectGuide guideBoxStyle={guideBoxStyle} />
                        )}

                        {/* ── Màn hình Lazy Loading xoay tròn 2.5s sau mỗi lần chụp (hồi đèn flash & xử lý ảnh) ── */}
                        {isFlashCoolingDown && (
                            <div className="selfbooth-loading-overlay animate-fade-in">
                                <div className="selfbooth-loading-spinner-box">
                                    <div className="selfbooth-spinner-ring" />
                                </div>
                            </div>
                        )}

                        {/* Countdown digits overlay */}
                        {!isSelfboothMode &&
                            isCapturingShot &&
                            currentCountdown > 0 && (
                                <div className="multi-shot-countdown-overlay">
                                    <div className="countdown-digits-translucent">
                                        {currentCountdown}
                                    </div>
                                </div>
                            )}

                        {/* Flying Snap Effect Animation */}
                        {!isSelfboothMode && snapshotFlyer && (
                            <div className="snapshot-flying-overlay">
                                <div className="snapshot-card-animate">
                                    <img
                                        src={snapshotFlyer.photoUrl}
                                        alt="Just Captured"
                                    />
                                    <div
                                        className="snapshot-card-badge"
                                        style={
                                            snapshotFlyer.isEdsdk
                                                ? {
                                                      background:
                                                          'linear-gradient(135deg, #0284c7, #0ea5e9)',
                                                      color: '#ffffff',
                                                      fontWeight: 800,
                                                  }
                                                : undefined
                                        }
                                    >
                                        {snapshotFlyer.isEdsdk
                                            ? `📸 Canon R100 (24MP) ➔ Ô ${snapshotFlyer.slotIndex + 1}`
                                            : `✨ Đã lưu vào ô ${snapshotFlyer.slotIndex + 1}`}
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* ── PHẦN 2 (GIỮA): REVIEW ẢNH VỪA CHỤP & CÔNG CỤ STUDIO WARM MINIMALIST ── */}
                {isSelfboothMode && (
                    <div className="selfbooth-lastshot-section">
                        {activeSelfboothPreviewPhoto ? (
                            <div className="selfbooth-review-deck">
                                <div className="selfbooth-lastshot-frame">
                                    <img
                                        src={
                                            activeSelfboothPreviewPhoto.enhancedPath ||
                                            activeSelfboothPreviewPhoto.compositedPath ||
                                            activeSelfboothPreviewPhoto.rawPath
                                        }
                                        alt={`Ảnh vừa chụp #${activeSelfboothPreviewIndex + 1}`}
                                        className="selfbooth-lastshot-img"
                                    />
                                    <span className="selfbooth-lastshot-badge">
                                        #{activeSelfboothPreviewIndex + 1} /{' '}
                                        {selfboothLibrary.length}
                                    </span>
                                </div>

                                <div className="selfbooth-studio-info-card">
                                    <div className="selfbooth-studio-copy">
                                        <span className="selfbooth-studio-title">
                                            Ảnh #{activeSelfboothPreviewIndex + 1} đã lưu
                                        </span>
                                        <span className="selfbooth-studio-hint">
                                            Nhấn remote hoặc chạm khung hình để chụp tiếp
                                        </span>
                                    </div>
                                    {selfboothStudioToggles}
                                </div>
                            </div>
                        ) : (
                            <div className="selfbooth-empty-banner">
                                <div className="selfbooth-empty-banner-left">
                                    <div className="selfbooth-empty-icon-box">
                                        <Camera size={24} strokeWidth={2} />
                                    </div>
                                    <div className="selfbooth-studio-copy">
                                        <span className="selfbooth-studio-title">
                                            Sẵn sàng chụp
                                        </span>
                                        <span className="selfbooth-studio-hint">
                                            Nhấn remote hoặc chạm vào khung hình để bắt đầu
                                        </span>
                                    </div>
                                </div>
                                {selfboothStudioToggles}
                            </div>
                        )}
                    </div>
                )}

                {/* ── PHẦN 3 (ĐÁY): DẢI ẢNH LỊCH SỬ TOUCH-FIRST ── */}
                {isSelfboothMode && (
                    <div
                        className="selfbooth-bottom-gallery"
                        ref={selfboothGalleryRef}
                    >
                        {selfboothLibrary.length === 0 ? (
                            <div className="selfbooth-bottom-gallery-empty">
                                Ảnh đã chụp sẽ xuất hiện tại đây
                            </div>
                        ) : (
                            selfboothLibrary.map((photo, idx) => {
                                const isPreviewing =
                                    activeSelfboothPreviewPhoto?.id === photo.id
                                return (
                                    <div
                                        key={photo.id}
                                        className={`selfbooth-thumb-card ${isPreviewing ? 'active' : ''}`}
                                        onClick={() =>
                                            setSelectedSelfboothPreviewId(
                                                photo.id
                                            )
                                        }
                                    >
                                        <img
                                            src={
                                                photo.enhancedPath ||
                                                photo.compositedPath ||
                                                photo.rawPath
                                            }
                                            alt={`Selfbooth ${idx + 1}`}
                                        />
                                        <span className="selfbooth-thumb-badge">
                                            {idx + 1}
                                        </span>
                                    </div>
                                )
                            })
                        )}
                    </div>
                )}

                {/* ── CỘT DẢI Ô DỌC: Chỉ hiển thị trong Photobooth ── */}
                {!isSelfboothMode && (
                    <LiveSlotsDock
                        totalShots={totalShots}
                        selectedFrameSize={selectedFrameSize}
                        slots={slots}
                        retakeSlotIndex={retakeSlotIndex}
                        justCapturedSlot={justCapturedSlot}
                        slotDeleteCounts={slotDeleteCounts}
                        isCapturingShot={isCapturingShot}
                        targetSlotDimensions={targetSlotDimensions}
                        is2x6={is2x6}
                        is9Grid={is9Grid}
                        onDeleteSlot={handleDeleteSlot}
                        onSelectRetakeSlot={setRetakeSlotIndex}
                    />
                )}
            </div>

            {/* ── Bottom Deck: Chỉ hiển thị cho Photobooth ── */}
            {!isSelfboothMode && (
                <footer className="capture-bottom-deck">
                    {/* ── PHOTOBOOTH MODE CONTROLS ── */}
                    <div className="bottom-deck-12col">
                        <div className="shutter-col-1" />
                        <div className="shutter-col-9">
                            <div className="capture-shutter-container">
                                {isPhotoboothFull &&
                                retakeSlotIndex === null ? (
                                    /* ĐÃ ĐỦ FULL ẢNH: Nút Hài Lòng & Tiếp Tục */
                                    <div
                                        style={{
                                            display: 'flex',
                                            flexDirection: 'column',
                                            alignItems: 'center',
                                        }}
                                    >
                                        <button
                                            className="start-capture-btn-pink proceed-glow-btn"
                                            id="proceed-theme-button"
                                            onClick={() => void handleProceedPhotobooth()}
                                        >
                                            <span>Tiếp Tục Chọn Frame</span>
                                        </button>
                                    </div>
                                ) : (
                                    /* CHƯA ĐỦ ẢNH HOẶC ĐANG CHỤP LẠI (RETAKE) */
                                    <button
                                        className="start-capture-btn-pink"
                                        id="start-capture-button"
                                        disabled={
                                            isCapturingShot ||
                                            isFlashCoolingDown
                                        }
                                        onClick={handleTakePhotoboothShot}
                                    >
                                        <Camera size={26} strokeWidth={2} />
                                        <span>
                                            {isCapturingShot
                                                ? `Đang đếm ngược...`
                                                : isFlashCoolingDown
                                                  ? `Đang xử lý ảnh...`
                                                  : retakeSlotIndex !== null
                                                    ? `📸 Chụp Lại Ô ${retakeSlotIndex + 1}`
                                                    : filledSlotsCount === 0
                                                      ? `Bắt đầu chụp (Ảnh 1 / ${totalShots})`
                                                      : `Chụp tiếp ảnh ${filledSlotsCount + 1} / ${totalShots}`}
                                        </span>
                                    </button>
                                )}

                                <div className="capture-aux-action-slot">
                                    {!isSelfboothMode &&
                                    isSessionActive &&
                                    !isCapturingShot ? (
                                        sessionResetCount < 1 ? (
                                            <button
                                                className="cancel-shoot-btn"
                                                onClick={
                                                    handleResetShootSession
                                                }
                                                title="Chỉ được phép chụp lại từ đầu 1 lần duy nhất"
                                            >
                                                ↩ Chụp lại từ đầu (Còn 1 lần)
                                            </button>
                                        ) : (
                                            <span
                                                className="cancel-shoot-used-text"
                                                title="Bạn đã dùng hết lượt chụp lại từ đầu"
                                            >
                                                🔒 Đã dùng lượt chụp lại (1/1)
                                            </span>
                                        )
                                    ) : null}
                                </div>
                            </div>
                        </div>
                        <div className="shutter-col-2" />
                    </div>
                </footer>
            )}

            {/* ── POPUP CONFIRM KẾT THÚC BUỔI CHỤP SELFBOOTH ── */}
            {showFinishConfirm && (
                <div
                    className="selfbooth-confirm-overlay"
                    onClick={() => setShowFinishConfirm(false)}
                >
                    <div
                        className="selfbooth-confirm-modal animate-pop"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <h3 className="selfbooth-confirm-title">
                            Xác nhận kết thúc?
                        </h3>
                        <div className="selfbooth-confirm-btn-group">
                            <button
                                className="btn-selfbooth-modal-cancel"
                                onClick={() => setShowFinishConfirm(false)}
                            >
                                Không
                            </button>
                            <button
                                className="btn-selfbooth-modal-confirm"
                                onClick={() => {
                                    setShowFinishConfirm(false)
                                    handleFinishSelfboothToReview()
                                }}
                            >
                                Có
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {/* ── MÀN HÌNH CHỜ XỬ LÝ LÀM ĐẸP AI TRƯỚC KHI VÀO MÀN HÌNH CHỌN FRAME / REVIEW ── */}
            {aiProcessingModal}
        </div>
    )
}
