import { useEffect, useState } from "react";
import { api, useScopeGuard } from "../api";
import { Button, Field, Notice } from "../ui";
import { userMarketLinkLabels, userMarketLinkSlots, type UserMarketCardChoice,
  type UserMarketLinkSlot, type UserMarketLinks, type UserMarketLinksSnapshot } from "../../../../packages/contracts/src/user-market-links";

const kindLabels: Record<string,string> = {agent:"وكيل",manufacturer:"مصنّع"};
const message = (error: unknown) => error instanceof Error ? error.message : "تعذر إكمال العملية";

export function UserMarketLinksEditor({userId}: {userId?: number}) {
  const path = userId === undefined ? "/profile/market-links" : `/users/${userId}/market-links`;
  const guard = useScopeGuard(path);
  const [snapshot,setSnapshot] = useState<UserMarketLinksSnapshot>();
  const [draft,setDraft] = useState<UserMarketLinks>();
  const [slot,setSlot] = useState<UserMarketLinkSlot|null>(null);
  const [search,setSearch] = useState("");
  const [choices,setChoices] = useState<UserMarketCardChoice[]>();
  const [lookupError,setLookupError] = useState("");
  const [notice,setNotice] = useState<{tone:"success"|"error"; text:string}>();
  const [busy,setBusy] = useState(false);
  const [load,setLoad] = useState(0);
  useEffect(()=>{
    const controller = new AbortController();
    api<UserMarketLinksSnapshot>(path,{signal:controller.signal}).then(value=>{
      if (controller.signal.aborted) return;
      setSnapshot(value); setDraft(value.links);
    }).catch(error=>{
      if (!controller.signal.aborted) setNotice({tone:"error",text:message(error)});
    });
    return ()=>controller.abort();
  },[path,load]);
  useEffect(()=>{
    if (!slot) return;
    const controller = new AbortController();
    const timer = window.setTimeout(()=>{
      const query = new URLSearchParams({slot,q:search});
      api<{items:UserMarketCardChoice[]}>(path+"/options?"+query,{signal:controller.signal}).then(result=>{
        if (!controller.signal.aborted) setChoices(result.items);
      }).catch(error=>{
        if (!controller.signal.aborted) setLookupError(message(error));
      });
    },search ? 260 : 0);
    return ()=>{window.clearTimeout(timer);controller.abort();};
  },[path,slot,search]);
  const change = (kind: UserMarketLinkSlot, value: UserMarketCardChoice|null) => {
    setDraft(old=>old&&({...old,[kind]:value})); setSlot(null);setNotice(undefined);
  };
  const changes = Object.fromEntries(userMarketLinkSlots.flatMap(kind=>{
    const oldId = snapshot?.links[kind]?.id??null, newId=draft?.[kind]?.id??null;
    return oldId===newId?[]:[[kind,newId]];
  }));
  async function save() {
    if (!snapshot || !Object.keys(changes).length || busy) return;
    setBusy(true);setSlot(null);setNotice(undefined);
    try {
      const result = await api<UserMarketLinksSnapshot>(path,{method:"PATCH",body:{revision:snapshot.revision,changes},signal:guard.signal});
      if (!guard.isCurrent()) return;
      setSnapshot(result);setDraft(result.links);setNotice({tone:"success",text:"حُفظ الربط بكروت السوق."});
    } catch(error) {
      if (guard.isCurrent()) setNotice({tone:"error",text:message(error)});
    } finally {
      if (guard.isCurrent()) setBusy(false);
    }
  }
  function reload() {
    setNotice(undefined);setSlot(null);setSnapshot(undefined);setDraft(undefined);setLoad(value=>value+1);
  }
  return <section className="form-full" aria-label="الربط بكروت السوق">
    <h3>الربط بكروت السوق</h3>
    <p className="muted">تعريف فقط، لا يمنح صلاحيات على الجهة.</p>
    {!draft&&!notice&&<p role="status">جارٍ تحميل الروابط…</p>}
    {draft&&<div className="form-grid">
      {userMarketLinkSlots.map(kind=><div key={kind} className="field">
        <strong>{userMarketLinkLabels[kind]}</strong>
        <span>{draft[kind]?.name??"غير مرتبط"}</span>
        <span className="actions">
          <Button type="button" variant="secondary" disabled={busy} aria-expanded={slot===kind} onClick={()=>{
            setSearch("");setChoices(undefined);setLookupError("");setSlot(slot===kind?null:kind);
          }}>{draft[kind]?"تغيير":"اختيار"} {userMarketLinkLabels[kind]}</Button>
          {draft[kind]&&<Button type="button" variant="secondary" disabled={busy} onClick={()=>change(kind,null)}>إزالة الربط</Button>}
        </span>
      </div>)}
      {slot&&<div className="form-full">
        <Field label={`ابحث عن ${userMarketLinkLabels[slot]} بالاسم أو الرقم`} value={search} maxLength={120}
          onChange={event=>{setChoices(undefined);setLookupError("");setSearch(event.target.value);}} />
        {lookupError?<Notice tone="error">{lookupError}</Notice>:!choices?<p role="status">جارٍ البحث…</p>:
          choices.length?<ul>{choices.map(choice=><li key={choice.id}>
            <button type="button" onClick={()=>change(slot,choice)}>{choice.name} · #{choice.id}{kindLabels[choice.kind]&&` · ${kindLabels[choice.kind]}`}</button>
          </li>)}</ul>:<p role="status">لا توجد كروت مطابقة.</p>}
      </div>}
    </div>}
    <div className="actions">
      {draft&&<Button type="button" disabled={busy||!Object.keys(changes).length} onClick={()=>void save()}>
        {busy?"جارٍ حفظ الربط…":"حفظ الربط"}
      </Button>}
      {notice?.tone==="error"&&<Button type="button" variant="secondary" disabled={busy} onClick={reload}>إعادة تحميل الخانات</Button>}
    </div>
    {notice&&<Notice tone={notice.tone}>{notice.text}</Notice>}
  </section>;
}
