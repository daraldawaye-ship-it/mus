import { useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import type { SessionResponse } from "../../../packages/contracts/src/index";
import { accountMobileHint, canonicalAccountMobile } from "../../../packages/contracts/src/account-phone";
import { api, useScopeGuard, useSession } from "./api";
import { Button, Dialog, Field, Notice } from "./ui";
import { Download, Share2, Smartphone, MonitorDown } from "lucide-react";
import {
  appleMobile, installInstructions, installSnapshot, observeInstall, requestInstall,
} from "./app-install";

// Keep manual steps visible if signing in remounts the app shell. No phone is stored.
let guideOpenedOnThisVisit = false;

/** Always-visible, ordinary-flow install invitation at the TOP of browser
 * sessions, including account creation and one-use direct-login links.
 * Browsers alone decide whether/when a native install prompt is allowed.
 */
export function InstallBanner() {
  const install = useSyncExternalStore(observeInstall, installSnapshot);
  const { user, loading, acceptRegistration } = useSession();
  const guard = useScopeGuard("public:install-phone");
  const [showGuide, setShowGuide] = useState(() => guideOpenedOnThisVisit);
  const [showPhone, setShowPhone] = useState(false);
  const [phoneInput, setPhoneInput] = useState("");
  const [phoneError, setPhoneError] = useState("");
  const [phoneStatus, setPhoneStatus] = useState<"password"|"failed"|null>(null);
  const sendingPhone = useRef(false);
  const apple = appleMobile(navigator.userAgent, navigator.platform, navigator.maxTouchPoints);
  const android = /Android/i.test(navigator.userAgent);
  const phone = apple || android || /Mobile|Mobi/i.test(navigator.userAgent);
  const embedded = /FBAN|FBAV|Instagram|\bwv\b|; wv\)|WhatsApp|Line\//i.test(navigator.userAgent);

  if (install.installed) return null;

  function installNow() {
    // A native prompt can only open synchronously from this user's click.
    if (install.prompt) {
      void requestInstall();
      return;
    }
    guideOpenedOnThisVisit = true;
    setShowGuide(true);
  }

  function closePhone() {
    setShowPhone(false);
    setPhoneInput("");
    setPhoneError("");
  }

  function beginInstall() {
    if (user) installNow();
    else if (!loading) setShowPhone(true);
  }

  async function usePhone(phone: string) {
    if (sendingPhone.current || !guard.isCurrent()) return;
    sendingPhone.current = true;
    setPhoneStatus(null);
    try {
      const result = await api<Partial<SessionResponse> & {status: string}>("/auth/visitor/enter", {
        method: "POST", body: { phone }, signal: guard.signal,
      });
      if (!guard.isCurrent()) return;
      if (result.status === "password_required") {
        setPhoneStatus("password");
      } else if (result.status === "authenticated" && result.user && result.csrf) {
        await acceptRegistration({ user: result.user, csrf: result.csrf, visitorOnly: true });
      } else {
        setPhoneStatus("failed");
      }
    } catch {
      if (guard.isCurrent()) setPhoneStatus("failed");
    } finally {
      sendingPhone.current = false;
    }
  }

  function confirmInstall(skip: boolean) {
    const entered = skip || user ? "" : phoneInput.trim();
    const phone = entered ? canonicalAccountMobile(entered) : null;
    if (entered && !phone) {
      setPhoneError(accountMobileHint);
      return;
    }
    closePhone();
    // Keep the browser's user gesture: opening installation never waits on login.
    installNow();
    if (phone) void usePhone(phone);
  }

  return (
    <aside className="app-install-banner" aria-label="تثبيت تطبيق الرئيسي"
      data-install-platform={apple ? "ios" : android ? "android" : "desktop"}>
      <div className="app-install-banner-heading">
        <img src="/site-icon.png" alt="" className="app-install-banner-icon" />
        <div className="app-install-banner-copy">
          <strong>ثبّت تطبيق الرئيسي على جهازك</strong>
          <span>افتحه من الشاشة الرئيسية مباشرة، واستفد من مزايا العمل دون إنترنت.</span>
          {apple && <small>للآيفون: مشاركة <Share2 size={13} aria-hidden="true" /> إضافة إلى الشاشة الرئيسية</small>}
        </div>
      </div>
      <button type="button" className="app-install-banner-action"
        onClick={beginInstall} disabled={install.busy || loading}>
        {apple || phone ? <Smartphone size={21} aria-hidden="true" /> :
          <MonitorDown size={21} aria-hidden="true" />}
        {install.busy ? "جارٍ فتح التثبيت…" :
          apple ? "تثبيت التطبيق على الآيفون" :
          phone ? "تثبيت التطبيق على الهاتف" : "تثبيت التطبيق على اللابتوب"}
        <Download size={18} aria-hidden="true" />
      </button>
      <Dialog open={showPhone && !user} onClose={closePhone} title="تثبيت تطبيق الرئيسي">
        <form className="stack" onSubmit={event => { event.preventDefault(); confirmInstall(false); }}>
          <p>أدخل رقم هاتفك لتسجيل الدخول والاستفادة من مزايا الحساب، مثل المشاركة في السوق. الرقم اختياري، ويمكنك التثبيت بدونه.</p>
          <Field label="رقم الهاتف (اختياري)" name="phone" type="tel" inputMode="tel" data-dialog-initial-focus
            autoComplete="tel" maxLength={40} dir="ltr" value={phoneInput}
            onChange={event => { setPhoneInput(event.target.value); setPhoneError(""); }} />
          {phoneError && <Notice tone="error">{phoneError}</Notice>}
          <div className="page-actions">
            <Button type="submit">موافق</Button>
            <Button type="button" variant="secondary" onClick={() => confirmInstall(true)}>التثبيت بدون رقم</Button>
          </div>
        </form>
      </Dialog>
      {phoneStatus && !user && <p className="app-install-banner-message" role="status">
        {phoneStatus === "password"
          ? "هذا الحساب يتطلب كلمة مرور. يمكنك إكمال تسجيل الدخول بعد التثبيت."
          : "لم يكتمل تسجيل الدخول بالرقم. يمكنك متابعة التثبيت وإعادة المحاولة من صفحة الدخول."}
        {" "}<Link to="/login">تسجيل الدخول</Link>
      </p>}
      {install.message && <p className="app-install-banner-message" role="status">{install.message}</p>}
      {showGuide && <div className="app-install-banner-guide" role="status">
        <strong>{apple ? "طريقة التثبيت على الآيفون" :
          android ? "طريقة التثبيت على أندرويد" : "طريقة التثبيت على اللابتوب"}</strong>
        {apple ? (
          <ol>
            {embedded && <li>افتح هذا الرابط في متصفح Safari بدل متصفح واتساب أو التطبيق الآخر.</li>}
            <li>في Safari اضغط <b>المشاركة</b> <Share2 size={16} aria-label="رمز المشاركة" /> من قائمة الصفحة.</li>
            <li>اختر <b>إضافة إلى الشاشة الرئيسية</b>.</li>
            <li>إن ظهر خيار <b>فتح كتطبيق ويب</b> فاتركه مفعّلًا، ثم اضغط <b>إضافة</b>.</li>
            <li>افتح <b>الرئيسي</b> من الأيقونة الجديدة على الشاشة الرئيسية.</li>
          </ol>
        ) : <p>{installInstructions(false, navigator.userAgent)}</p>}
        <small>لا يحتاج الأمر إلى متجر التطبيقات. إذا لم يظهر خيار التثبيت، جرّب متصفحًا داعمًا.</small>
      </div>}
    </aside>
  );
}
