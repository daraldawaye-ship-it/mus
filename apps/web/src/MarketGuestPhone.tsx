import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowLeft } from "lucide-react";
import type { SessionResponse } from "../../../packages/contracts/src/index";
import { accountMobileHint, canonicalAccountMobile } from "../../../packages/contracts/src/account-phone";
import { api, useScopeGuard, useSession } from "./api";

export function MarketGuestPhone() {
  const { user, loading, acceptRegistration, loginWithPassword } = useSession();
  const guard = useScopeGuard("public:market-guest-phone");
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const [phone, setPhone] = useState("");
  const [protectedPhone, setProtectedPhone] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (protectedPhone) input.current?.focus();
  }, [protectedPhone]);

  if (loading || user) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending.current || !guard.isCurrent()) return;
    const normalized = protectedPhone ?? canonicalAccountMobile(phone);
    if (!normalized) {
      setError(accountMobileHint);
      input.current?.focus();
      return;
    }
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      if (protectedPhone) {
        await loginWithPassword(protectedPhone, password);
        return;
      }
      const response = await api<Partial<SessionResponse> & {status: string}>("/auth/visitor/enter", {
        method: "POST", body: { phone: normalized }, signal: guard.signal,
      });
      if (!guard.isCurrent()) return;
      if (response.status === "password_required") {
        setProtectedPhone(normalized);
      } else if (response.status === "authenticated" && response.user && response.csrf) {
        await acceptRegistration({ user: response.user, csrf: response.csrf, visitorOnly: true });
      } else {
        setError("لم يكتمل الدخول. أعد المحاولة.");
      }
    } catch {
      if (guard.isCurrent()) setError(protectedPhone
        ? "لم يكتمل الدخول. تحقّق من كلمة المرور والاتصال."
        : "لم يكتمل الدخول. تحقّق من الاتصال وأعد المحاولة.");
    } finally {
      sending.current = false;
      if (guard.isCurrent()) {
        setBusy(false);
        setPassword("");
      }
    }
  }

  return <form className="market-guest-phone" onSubmit={submit} aria-busy={busy}>
    <div className="market-guest-phone-row">
      <label htmlFor={id}>{protectedPhone ? "أدخل كلمة المرور للمتابعة" : "أدخل رقم هاتفك للحصول على مميزات أكثر"}</label>
      <input key={protectedPhone ? "password" : "phone"} ref={input} id={id}
        name={protectedPhone ? "password" : "phone"}
        type={protectedPhone ? "password" : "tel"} inputMode={protectedPhone ? undefined : "tel"}
        autoComplete={protectedPhone ? "current-password" : "tel"}
        dir="ltr" maxLength={protectedPhone ? 200 : 40} required
        aria-invalid={Boolean(error)} aria-describedby={error ? id + "-error" : undefined}
        disabled={busy} value={protectedPhone ? password : phone}
        onChange={event => {
          if (protectedPhone) setPassword(event.target.value);
          else setPhone(event.target.value);
          setError("");
        }} />
      <button type="submit" disabled={busy} aria-label="متابعة تسجيل الدخول" title="متابعة تسجيل الدخول">
        <ArrowLeft size={16} aria-hidden="true" />
      </button>
    </div>
    {error && <p id={id + "-error"} role="alert">{error}</p>}
    {protectedPhone && <button type="button" className="market-guest-phone-change" disabled={busy}
      onClick={() => { setProtectedPhone(null); setPassword(""); setError(""); }}>تغيير الرقم</button>}
  </form>;
}
