/**
 * @file PhotoboothCaptureGuideModal.tsx
 * Popup hướng dẫn lưu ý trước khi chụp cho chế độ Photobooth, hiển thị trực tiếp bên trong màn CaptureScreen:
 * giữ đồng bộ thiết kế Reference UI (nền kem #fdf5ed, viền vẽ tay .brush-border-brown, nút oval .nav-pill-btn),
 * không có bộ đếm tự đóng — khách đọc xong tự bấm "bắt đầu" để đóng popup và bắt đầu tính giờ phiên chụp 03:30.
 * Phụ thuộc: react, lucide-react, components/reference/reference.css, components/reference/fonts.css.
 */

import { Camera, Clock, RotateCcw, Timer } from 'lucide-react'
import './PhotoboothCaptureGuideModal.css'

const REFERENCE_ASSET_BASE = `${import.meta.env.BASE_URL}reference-ui/`

interface PhotoboothCaptureGuideModalProps {
    onStart: () => void
}

interface GuideCardItem {
    num: string
    icon: 'clock' | 'timer' | 'rotate' | 'camera'
    title: string
    desc: string
    tag: string
}

const PHOTOBOOTH_GUIDE_CARDS: GuideCardItem[] = [
    {
        num: '01',
        icon: 'clock',
        title: 'Thời gian chụp 3 phút 30 giây',
        desc: 'Đồng hồ chưa chạy khi hướng dẫn đang mở. Khi hết 03:30, máy tự chuyển sang bước chọn khung với các ảnh đã chụp.',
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
        title: 'Nhấn nút chụp trên màn hình',
        desc: 'Chạm vào nút "Bắt đầu chụp" trên màn hình để bắt đầu chụp từng tấm.',
        tag: 'Chạm để chụp',
    },
]

function renderGuideIcon(kind: GuideCardItem['icon']) {
    const color = '#653125'
    switch (kind) {
        case 'clock':
            return <Clock size={26} strokeWidth={2.1} color={color} />
        case 'timer':
            return <Timer size={26} strokeWidth={2.1} color={color} />
        case 'rotate':
            return <RotateCcw size={26} strokeWidth={2.1} color={color} />
        case 'camera':
        default:
            return <Camera size={26} strokeWidth={2.1} color={color} />
    }
}

export function PhotoboothCaptureGuideModal({
    onStart,
}: PhotoboothCaptureGuideModalProps) {
    return (
        <div
            className="reference-kiosk pb-guide-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pb-guide-modal-title"
            id="photobooth-capture-guide-modal"
        >
            <div className="brush-border-brown pb-guide-modal-dialog">
                <header className="pb-guide-modal-header">
                    <h2
                        id="pb-guide-modal-title"
                        className="pb-guide-modal-title"
                    >
                        Lưu ý trước khi chụp
                    </h2>
                </header>

                <div className="pb-guide-modal-grid">
                    {PHOTOBOOTH_GUIDE_CARDS.map((card) => (
                        <article
                            key={card.num}
                            className="brush-border-brown pb-guide-modal-card"
                        >
                            <div
                                className="pb-guide-modal-card-icon"
                                aria-hidden="true"
                            >
                                {renderGuideIcon(card.icon)}
                            </div>
                            <div className="pb-guide-modal-card-body">
                                <div className="pb-guide-modal-card-head">
                                    <h3 className="pb-guide-modal-card-title">
                                        {card.num}. {card.title}
                                    </h3>
                                    <span className="pb-guide-modal-card-tag">
                                        {card.tag}
                                    </span>
                                </div>
                                <p className="pb-guide-modal-card-desc">
                                    {card.desc}
                                </p>
                            </div>
                        </article>
                    ))}
                </div>

                <footer className="pb-guide-modal-footer">
                    <button
                        type="button"
                        className="nav-pill-btn interactive-btn pb-guide-modal-start-btn"
                        onClick={onStart}
                        id="pb-guide-modal-start-button"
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
                </footer>
            </div>
        </div>
    )
}
