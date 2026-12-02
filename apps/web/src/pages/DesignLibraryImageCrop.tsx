import { useRef, useState, type PointerEvent } from "react";

type Rect = { left: number; top: number; right: number; bottom: number };
type Point = { x: number; y: number };
const full: Rect = { left: 0, top: 0, right: 100, bottom: 100 };
const labels = { left: "الحد الأيسر", right: "الحد الأيمن", top: "الحد الأعلى", bottom: "الحد الأسفل" };
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export default function DesignLibraryImageCrop({ src, onCancel, onCrop }: {
  src: string;
  onCancel: () => void;
  onCrop: (image: Blob) => void;
}) {
  const img = useRef<HTMLImageElement>(null);
  const drag = useRef<{ id: number; from: Point; prior: Rect } | null>(null);
  const [box, setBox] = useState<Rect>(full);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const point = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: clamp((e.clientX - r.left) * 100 / r.width, 0, 100),
      y: clamp((e.clientY - r.top) * 100 / r.height, 0, 100),
    };
  };
  const move = (e: PointerEvent<HTMLDivElement>, finish = false) => {
    const old = drag.current;
    if (!old || old.id !== e.pointerId) return;
    const to = point(e);
    const rect = { left: Math.min(old.from.x, to.x), right: Math.max(old.from.x, to.x),
      top: Math.min(old.from.y, to.y), bottom: Math.max(old.from.y, to.y) };
    if (!finish || (rect.right - rect.left >= 1 && rect.bottom - rect.top >= 1)) setBox(rect);
    else setBox(old.prior);
    if (finish) drag.current = null;
  };
  const edge = (key: keyof Rect, value: number) => setBox(prev => {
    const min = key === "right" ? prev.left + 1 : key === "bottom" ? prev.top + 1 : 0;
    const max = key === "left" ? prev.right - 1 : key === "top" ? prev.bottom - 1 : 100;
    return { ...prev, [key]: clamp(value, min, max) };
  });
  const apply = () => {
    const source = img.current;
    if (!source?.naturalWidth || pending || drag.current) return;
    const nw = source.naturalWidth, nh = source.naturalHeight;
    const x = Math.floor(nw * box.left / 100), y = Math.floor(nh * box.top / 100);
    const w = Math.ceil(nw * box.right / 100) - x, h = Math.ceil(nh * box.bottom / 100) - y;
    if (w < 1 || h < 1 || w * h > 16_000_000 || w > 8192 || h > 8192) {
      setError("حدّد مساحة أصغر للقص."); return;
    }
    setPending(true);
    setError("");
    try {
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("canvas");
      context.drawImage(source, x, y, w, h, 0, 0, w, h);
      canvas.toBlob(value => {
        if (value) onCrop(value);
        else { setError("تعذّر قص الصورة."); setPending(false); }
      }, "image/png");
    } catch {
      setError("تعذّر قص الصورة.");
      setPending(false);
    }
  };
  return <div className="design-stack">
    <small className="design-muted">اسحب على الصورة لتحديد الجزء المطلوب، أو اضبط حدود القص أدناه.</small>
    <div className="design-crop-surface"
      onPointerDown={e => {
        if (!ready || pending || e.button !== 0 || drag.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, from: point(e), prior: box };
      }}
      onPointerMove={e => move(e)}
      onPointerUp={e => move(e, true)}
      onLostPointerCapture={() => { if (drag.current) { setBox(drag.current.prior); drag.current = null; } }}>
      <img ref={img} src={src} alt="الصورة المراد قصها" draggable={false}
        onLoad={() => setReady(true)} onError={() => setError("تعذّرت قراءة الصورة.")} />
      {ready && <span className="design-crop-selection" aria-hidden="true" style={{
        left: box.left + "%", top: box.top + "%", width: box.right - box.left + "%", height: box.bottom - box.top + "%",
      }} />}
    </div>
    <div className="design-crop-edges">
      {(Object.keys(labels) as (keyof Rect)[]).map(key => <label key={key} className="design-field">
        {labels[key]}
        <input type="range" dir="ltr" min={0} max={100} step={1} value={Math.round(box[key])}
          disabled={!ready || pending} onChange={e => edge(key, Number(e.currentTarget.value))} />
      </label>)}
    </div>
    {error && <span role="alert">{error}</span>}
    <div className="design-inline">
      <button type="button" className="button button-secondary design-btn-sm" onClick={apply} disabled={!ready || pending}>تطبيق القص</button>
      <button type="button" className="button button-secondary design-btn-sm" onClick={() => setBox(full)} disabled={pending}>إعادة التحديد</button>
      <button type="button" className="button button-secondary design-btn-sm" onClick={onCancel} disabled={pending}>إلغاء</button>
    </div>
  </div>;
}
