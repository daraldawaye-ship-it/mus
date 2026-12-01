import {useEffect,useId,useRef,useState,type ReactNode} from "react";
import {ChevronDown,ChevronUp} from "lucide-react";

/** Nonmodal extra details, anchored within the originating card. */
export function InlineDisclosure({children}:{children:ReactNode}){
  const [open,setOpen]=useState(false);
  const root=useRef<HTMLDivElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const id=useId();
  useEffect(()=>{
    if(!open)return;
    function outside(event:PointerEvent){
      if(root.current&&!event.composedPath().includes(root.current))setOpen(false);
    }
    function escape(event:KeyboardEvent){
      if(event.key!=="Escape"||event.defaultPrevented)return;
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener("pointerdown",outside);
    root.current?.addEventListener("keydown",escape);
    const element=root.current;
    return ()=>{
      document.removeEventListener("pointerdown",outside);
      element?.removeEventListener("keydown",escape);
    };
  },[open]);
  const label=open?"إخفاء التفاصيل":"إظهار المزيد من التفاصيل";
  const Icon=open?ChevronUp:ChevronDown;
  return <div className="inline-disclosure" data-open={open||undefined} ref={root}>
    <button type="button" className="inline-disclosure-trigger" ref={trigger} aria-label={label}
      title={label} aria-expanded={open} aria-controls={id} onClick={()=>setOpen(value=>!value)}>
      <Icon size={16} aria-hidden="true"/>
    </button>
    <div id={id} className="inline-disclosure-panel" hidden={!open} role="region" aria-label="تفاصيل إضافية">
      {open&&children}
    </div>
  </div>;
}
