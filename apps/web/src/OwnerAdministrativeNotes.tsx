import { useEffect, useId, useState } from "react";
import { api, ApiFailure, useSession } from "./api";
import { errorMessage } from "./phase2";

// Load the dedicated endpoint so the server can enforce the field's own access.
export function OwnerAdministrativeNotes({
  companyId, kind, recordId,
}: {
  companyId: number;
  kind: "items" | "accounts";
  recordId: number;
}) {
  const { user } = useSession();
  const inputId = useId();
  const [notes, setNotes] = useState("");
  const [expected, setExpected] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const url = `/companies/${companyId}/${kind}/${recordId}/administrative-notes`;
  const loadScope = user && (kind === "items" || user.owner) ? `${user.id}:${url}` : null;
  const [access, setAccess] = useState<{ scope: string; edit: boolean } | null>(null);
  const mayView = access?.scope === loadScope;
  const mayEdit = mayView && access?.edit === true;

  useEffect(() => {
    if (!loadScope) return;
    const controller = new AbortController();
    setLoading(true);
    setAccess(null);
    setError("");
    setMessage("");
    void api<{ notes: string; canEdit?: boolean }>(url, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setNotes(result.notes);
        setExpected(result.notes);
        setAccess({ scope: loadScope, edit: result.canEdit ?? (kind === "accounts") });
      })
      .catch(reason => {
        if (!controller.signal.aborted && !(reason instanceof ApiFailure && reason.status === 403))
          setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [url, kind, loadScope]);

  if (!loadScope || (!mayView && (!user?.owner || (!loading && !error)))) return null;

  async function save() {
    if (!mayEdit || loading || saving || notes === expected) return;
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const result = await api<{notes: string}>(url, {
        method: "PATCH", body: { notes, expected },
      });
      setNotes(result.notes);
      setExpected(result.notes);
      setMessage("تم حفظ الملاحظات الإدارية.");
    } catch (reason) {
      setError(errorMessage(reason));
      if (reason instanceof ApiFailure && reason.status === 403) {
        setAccess(null);
        setNotes("");
        setExpected("");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="form-stack" style={{ marginBlock: "8px" }}>
      <label htmlFor={inputId}><strong>ملاحظات إدارية</strong>{kind === "accounts" && <small className="muted"> — للمالك فقط</small>}</label>
      {loading ? <small className="muted">جارٍ تحميل الملاحظات…</small> : mayView && (
        <>
          <textarea
            id={inputId}
            value={notes}
            maxLength={5000}
            rows={3}
            dir="auto"
            style={{ width: "100%", boxSizing: "border-box", minHeight: 78 }}
            placeholder="مثل: تمت مراجعة الحساب أو متابعة الصنف…"
            disabled={saving}
            readOnly={!mayEdit}
            onChange={event => { setNotes(event.target.value); setMessage(""); }}
          />
          <div className="form-actions">
            {mayEdit && <button type="button" disabled={saving || notes === expected}
              onClick={() => void save()}>
              {saving ? "جارٍ الحفظ…" : "حفظ الملاحظات"}
            </button>}
            {message && <small role="status">{message}</small>}
          </div>
        </>
      )}
      {error && <small role="alert" style={{ color: "var(--danger, #b42318)" }}>{error}</small>}
    </section>
  );
}
