import { useState, type FormEvent } from "react";
import { api } from "./api";
import { Button, Dialog, Field, Notice, Select } from "./ui";
import { errorMessage } from "./phase2";

const kinds = {
  PUBLIC_APP_OFFER: "عرض عام",
  PUBLIC_APP_VISIT_REMINDER: "تذكير بزيارة التطبيق",
} as const;
type Code = keyof typeof kinds;
type Draft = { code: Code; title: string; message: string; requestId: string };

export function PublicNoticePublisher({ onPublished }: { onPublished: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState<Code>("PUBLIC_APP_OFFER");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState<number | null>(null);
  function close() {
    if (busy) return;
    setOpen(false);
    setDraft(null);
    setError("");
  }
  function preview(event: FormEvent) {
    event.preventDefault();
    const trimmedTitle = title.trim(), trimmedMessage = message.trim();
    if (!trimmedTitle || !trimmedMessage) return;
    setError("");
    setDraft({ code, title: trimmedTitle, message: trimmedMessage, requestId: crypto.randomUUID() });
  }
  async function publish() {
    if (!draft || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ recipients: number }>("/notifications/public-announcements", {
        method: "POST", body: { ...draft, confirmPublish: true },
      });
      setSent(result.recipients);
      setDraft(null);
      setTitle("");
      setMessage("");
      setOpen(false);
      void onPublished().catch(() => {});
    } catch (cause) {
      setError(errorMessage(cause));
    } finally { setBusy(false); }
  }
  return <>
    <Button variant="secondary" onClick={() => { setSent(null); setOpen(true); }}>تنبيه عام جديد</Button>
    {sent !== null && <span role="status">الحسابات التي أضيف لها التنبيه: {sent}</span>}
    {open && <Dialog open={open} title={draft ? "معاينة التنبيه العام" : "تنبيه عام جديد"} onClose={close}>
      <p>يظهر لكل الحسابات النشطة، فلا تكتب فيه معلومات خاصة أو بيانات قضايا.</p>
      {draft ? <>
        <p><strong>{draft.title}</strong></p>
        <p style={{ whiteSpace: "pre-wrap" }}>{draft.message}</p>
        <div className="form-actions">
          <Button disabled={busy} onClick={() => void publish()}>{busy ? "جارٍ النشر…" : "نشر للجميع"}</Button>
          <Button variant="secondary" disabled={busy} onClick={() => { setDraft(null); setError(""); }}>رجوع للتعديل</Button>
        </div>
      </> : <form onSubmit={preview}>
        <Select label="النوع" value={code} onChange={e => setCode(e.target.value as Code)}>
          {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select>
        <Field label="عنوان التنبيه" required maxLength={100} value={title} onChange={e => setTitle(e.target.value)} />
        <label className="field">البيان<textarea rows={4} required maxLength={300}
          value={message} onChange={e => setMessage(e.target.value)} /></label>
        <Button type="submit">معاينة</Button>
      </form>}
      {error && <Notice tone="error">{error}</Notice>}
    </Dialog>}
  </>;
}
