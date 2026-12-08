/**
 * @file CaptureGuideScreen.tsx
 * Màn hình hướng dẫn lưu ý trước khi chụp (sau khi thanh toán thành công và trước khi vào buồng chụp):
 * kế thừa hoàn toàn hệ thống thiết kế Reference UI (nền kem #fdf5ed, font Noto Serif SC + Google Sans Flex,
 * viền vẽ tay .brush-border-brown, thanh header/footer và nút oval .nav-pill-btn đồng bộ với Payment & CameraBooth).
 * Phụ thuộc: react, lucide-react, store/appStore, components/reference/reference.css, components/reference/fonts.css.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
    Camera,
    CheckCircle2,
    Clock,
    Radio,
    RotateCcw,
    Timer,
    Zap,
} from 'lucide-react'
import { useAppStore } from '../store/appStore'
import { BRAND_LOGO_SRC } from '../lib/brandLogo'
import { DEFAULT_SELFBOOTH_DURATION_SECONDS } from '../lib/constants'
import '../components/reference/fonts.css'
import '../components/reference/reference.css'
import './CaptureGuideScreen.css'

const REFERENCE_ASSET_BASE = `${import.meta.env.BASE_URL}reference-ui/`
const GUIDE_AUTO_PROCEED_SECONDS = 120

function formatCountdownMMSS(totalSec: number): string {
    const safe = Math.max(0, totalSec)
    const mins = Math.floor(safe / 60)
    const secs = safe % 60
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

interface GuideCardItem {
    num: string
    icon: 'clock' | 'timer' | 'rotate' | 'camera' | 'remote' | 'zap'
    title: string
    desc: string
    tag: string
}

export default function CaptureGuideScreen() {
    const {
        setScreen,
        eventConfig,
        session,
        startPhotoboothSessionTimer,
    } = useAppStore()

    const isSelfbooth = eventConfig.captureMode === 'selfbooth'
    const [secondsLeft, setSecondsLeft] = useState<number>(
        GUIDE_AUTO_PROCEED_SECONDS
    )
    const hasProceededRef = useRef(false)

    const [viewport, setViewport] = useState({
        scale: 1,
        stageW: isSelfbooth ? 1080 : 1920,
        stageH: isSelfbooth ? 1920 : 1080,
    })

    useEffect(() => {
        const updateViewport = () => {
            const vw = Math.max(window.innerWidth, 320)
            const vh = Math.max(window.innerHeight, 240)
            if (isSelfbooth) {
                const scale = Math.min(vw / 1080, vh / 1920)
                setViewport({ scale, stageW: 1080, stageH: 1920 })
                return
            }
            const scale = Math.min(vw / 1920, vh / 1080)
            setViewport({
                scale,
                stageW: Math.round(vw / scale),
                stageH: Math.round(vh / scale),
            })
        }
        updateViewport()
        window.addEventListener('resize', updateViewport)
        return () => window.removeEventListener('resize', updateViewport)
    }, [isSelfbooth])

    const selfboothMinutes = Math.max(
        1,
        Math.round(
            ((session?.durationSeconds && session.durationSeconds > 0
                ? session.durationSeconds
                : eventConfig.selfboothDurationSeconds) ||
                DEFAULT_SELFBOOTH_DURATION_SECONDS) / 60
        )
    )

    const handleStartCapture = useCallback(() => {
        if (hasProceededRef.current) return
        hasProceededRef.current = true
        if (!isSelfbooth) {
            startPhotoboothSessionTimer()
        }
        setScreen('capture')
    }, [isSelfbooth, setScreen, startPhotoboothSessionTimer])

    useEffect(() => {
        const timer = window.setInterval(() => {
            setSecondsLeft((prev) => (prev <= 1 ? 0 : prev - 1))
        }, 1000)

        return () => window.clearInterval(timer)
    }, [])

    useEffect(() => {
        if (secondsLeft <= 0) {
            handleStartCapture()
        }
    }, [secondsLeft, handleStartCapture])

    const cards: GuideCardItem[] = isSelfbooth
        ? [
              {
                  num: '01',
                  icon: 'remote',
                  title: 'Bấm Remote để chụp không giới hạn',
                  desc: 'Bấm nút trên Remote cầm tay để chụp (đếm ngược 2 giây mỗi tấm).',
                  tag: 'Remote Clicker',
              },
              {
                  num: '02',
                  icon: 'zap',
                  title: 'Chờ đèn Flash hồi khoảng 2.5 giây',
                  desc: 'Sau tiếng màn trập, chờ khoảng 2.5 giây để đèn nạp đủ sáng rồi hãy bấm tấm tiếp theo.',
                  tag: 'Hồi đèn 2.5s',
              },
              {
                  num: '03',
                  icon: 'clock',
                  title: `Tự động kết thúc khi hết ${selfboothMinutes} phút`,
                  desc: 'Hết thời gian gói, máy tự tổng hợp toàn bộ ảnh đã chụp và tạo mã QR tải về.',
                  tag: `${selfboothMinutes} Phút`,
              },
              {
                  num: '04',
                  icon: 'camera',
                  title: 'Đứng giữa màn hình & nhìn vào camera',
                  desc: 'Mời bạn đứng vào giữa màn hình và nhìn thẳng vào camera trước mặt.',
                  tag: 'Giữa khung • Nhìn camera',
              },
          ]
        : [
              {
                  num: '01',
                  icon: 'clock',
                  title: 'Thời gian chụp 3 phút 30 giây',
                  desc: 'Đồng hồ chưa chạy ở màn hình này. Khi hết 03:30, máy tự chuyển sang bước chọn khung với các ảnh đã chụp.',
                  tag: 'Chưa tính giờ',
              },
              {
                  num: '02',
                  icon: 'timer',
                  title: 'Chọn đếm ngược trước tấm đầu',
                  desc: 'Bạn có thể chọn 8s hoặc 5s ở cạnh màn chụp trước khi chụp tấm số 1 (sau tấm 1 sẽ khóa).',
                  tag: '8s • 5s',
              },
              {
                  num: '03',
                  icon: 'rotate',
                  title: 'Xóa & chụp lại tối đa 2 lần',
                  desc: 'Chưa ưng tấm nào, chạm vào ô ảnh đó ở cột bên phải để xóa và chụp lại (tối đa 2 lượt xóa/phiên).',
                  tag: 'Tối đa 2 lần',
              },
              {
                  num: '04',
                  icon: 'camera',
                  title: 'Đứng giữa màn hình & nhìn vào camera',
                  desc: 'Mời bạn đứng vào giữa màn hình và nhìn thẳng vào camera trước mặt.',
                  tag: 'Giữa khung • Nhìn camera',
              },
          ]

    function renderIcon(kind: GuideCardItem['icon']) {
        const size = isSelfbooth ? 28 : 30
        const color = '#653125'
        switch (kind) {
            case 'clock':
                return <Clock size={size} strokeWidth={2.1} color={color} />
            case 'timer':
                return <Timer size={size} strokeWidth={2.1} color={color} />
            case 'rotate':
                return (
                    <RotateCcw size={size} strokeWidth={2.1} color={color} />
                )
            case 'remote':
                return <Radio size={size} strokeWidth={2.1} color={color} />
            case 'zap':
                return <Zap size={size} strokeWidth={2.1} color={color} />
            case 'camera':
            default:
                return <Camera size={size} strokeWidth={2.1} color={color} />
        }
    }

    const sessionTimerBadge = isSelfbooth
        ? `${String(selfboothMinutes).padStart(2, '0')}:00s`
        : '03:30s'

    const formattedWaitCountdown = formatCountdownMMSS(secondsLeft)
    const statusBannerText =
        session && session.paidAmount > 0
            ? `Đã nhận thanh toán • Tự động vào chụp sau ${formattedWaitCountdown}`
            : `Sẵn sàng vào buồng chụp • Tự động chuyển sau ${formattedWaitCountdown}`

    // Tọa độ chuẩn 4 thẻ 2x2 trên stage 1920x1080 (khớp đối xứng với ConfirmInfo & Payment)
    const photoboothCardPositions = [
        { left: 320, top: 318 },
        { left: 992, top: 318 },
        { left: 320, top: 586 },
        { left: 992, top: 586 },
    ]

    return (
        <div
            className={`reference-kiosk fotolism-viewport theme-light capture-guide-viewport ${isSelfbooth ? 'portrait-916' : ''}`}
            id="capture-guide-screen"
        >
            {/* Bộ lọc nét vẽ tay Fotolism đồng bộ với ConfirmInfo / Payment / CameraBooth */}
            <svg
                width="0"
                height="0"
                style={{ position: 'absolute', pointerEvents: 'none' }}
                aria-hidden="true"
            >
                <defs>
                    <filter
                        id="fotolism-brush-stroke"
                        x="-4%"
                        y="-4%"
                        width="108%"
                        height="108%"
                    >
                        <feTurbulence
                            type="fractalNoise"
                            baseFrequency="0.08"
                            numOctaves="3"
                            seed="7"
                            result="brushNoise"
                        />
                        <feDisplacementMap
                            in="SourceGraphic"
                            in2="brushNoise"
                            scale="2.1"
                            xChannelSelector="R"
                            yChannelSelector="G"
                        />
                    </filter>
                </defs>
            </svg>

            <div
                className="fotolism-stage"
                style={{
                    width: viewport.stageW,
                    height: viewport.stageH,
                    transform: `translate(-50%, -50%) scale(${viewport.scale})`,
                }}
            >
                {/* Header chuẩn các màn Kiosk: Logo (trái) + Tiêu đề Serif (giữa) + Đồng hồ nháp (phải) */}
                <div className="header-bar-adaptive">
                    <div className="brand-logo" style={{ cursor: 'default' }}>
                        <img
                            alt="fotolism"
                            src={BRAND_LOGO_SRC}
                            style={{ objectFit: 'contain' }}
                        />
                    </div>

                    {!isSelfbooth && (
                        <div className="capture-guide-ref-heading">
                            <p className="capture-guide-ref-title">
                                Lưu ý trước khi chụp
                            </p>
                            <p className="capture-guide-ref-subtitle">
                                Thời gian 03:30 chỉ bắt đầu tính khi bạn bấm bắt
                                đầu chụp.
                            </p>
                        </div>
                    )}

                    <div
                        className="timer-shell"
                        title="Thời lượng phiên chụp (chưa bắt đầu đếm)"
                    >
                        <div className="timer-oval-img">
                            <img
                                alt=""
                                src={`${REFERENCE_ASSET_BASE}s_ellipse2.svg`}
                            />
                        </div>
                        <p className="timer-text" style={{ color: '#653125' }}>
                            {sessionTimerBadge}
                        </p>
                    </div>
                </div>

                {/* Vùng nội dung chính */}
                {isSelfbooth ? (
                    <div className="capture-guide-portrait-body">
                        <div className="capture-guide-ref-heading is-portrait">
                            <p className="capture-guide-ref-title is-portrait">
                                Lưu ý trước khi tự chụp
                            </p>
                            <p className="capture-guide-ref-subtitle is-portrait">
                                Cầm sẵn Remote trên tay. Thời gian{' '}
                                {selfboothMinutes} phút bắt đầu khi bạn vào
                                chụp.
                            </p>
                        </div>

                        <div className="capture-guide-portrait-list">
                            {cards.map((card) => (
                                <article
                                    key={card.num}
                                    className="brush-border-brown capture-guide-card-ref is-portrait"
                                >
                                    <div
                                        className="capture-guide-card-icon-ref"
                                        aria-hidden="true"
                                    >
                                        {renderIcon(card.icon)}
                                    </div>
                                    <div className="capture-guide-card-content-ref">
                                        <div className="capture-guide-card-head-ref">
                                            <h2 className="capture-guide-card-title-ref">
                                                {card.num}. {card.title}
                                            </h2>
                                            <span className="capture-guide-card-tag-ref">
                                                {card.tag}
                                            </span>
                                        </div>
                                        <p className="capture-guide-card-desc-ref">
                                            {card.desc}
                                        </p>
                                    </div>
                                </article>
                            ))}
                        </div>
                    </div>
                ) : (
                    <div className="screen-canvas-center">
                        {cards.map((card, idx) => {
                            const pos = photoboothCardPositions[idx]
                            return (
                                <article
                                    key={card.num}
                                    className="brush-border-brown capture-guide-card-ref"
                                    style={{
                                        position: 'absolute',
                                        left: pos.left,
                                        top: pos.top,
                                        width: 608,
                                        height: 236,
                                    }}
                                >
                                    <div
                                        className="capture-guide-card-icon-ref"
                                        aria-hidden="true"
                                    >
                                        {renderIcon(card.icon)}
                                    </div>
                                    <div className="capture-guide-card-content-ref">
                                        <div className="capture-guide-card-head-ref">
                                            <h2 className="capture-guide-card-title-ref">
                                                {card.num}. {card.title}
                                            </h2>
                                            <span className="capture-guide-card-tag-ref">
                                                {card.tag}
                                            </span>
                                        </div>
                                        <p className="capture-guide-card-desc-ref">
                                            {card.desc}
                                        </p>
                                    </div>
                                </article>
                            )
                        })}
                    </div>
                )}

                {/* Thanh đáy chuẩn Reference UI: Status badge (giữa) + Nút oval vẽ tay (phải) */}
                <div className="bottom-bar-adaptive">
                    <div
                        className="nav-pill-btn"
                        style={{ visibility: 'hidden', pointerEvents: 'none' }}
                        aria-hidden="true"
                    />

                    <div className="brush-border-black capture-guide-status-pill">
                        <CheckCircle2
                            size={24}
                            strokeWidth={2.3}
                            color="#146e40"
                        />
                        <span>{statusBannerText}</span>
                    </div>

                    <button
                        type="button"
                        className="nav-pill-btn interactive-btn"
                        onClick={handleStartCapture}
                    >
                        <div className="nav-pill-oval">
                            <img
                                alt=""
                                src={`${REFERENCE_ASSET_BASE}p_ellipse3.svg`}
                            />
                        </div>
                        <span
                            className="nav-pill-label"
                            style={{ color: '#f7f8e0' }}
                        >
                            bắt đầu
                        </span>
                    </button>
                </div>
            </div>
        </div>
    )
}
