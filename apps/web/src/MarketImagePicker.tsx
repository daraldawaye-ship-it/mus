import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ClipboardPaste, ImagePlus } from "lucide-react";
import { Button } from "./ui";
import "./pages/DesignLibraryPage.css";
import "./MarketImagePicker.css";

const Crop = lazy(() => import("./pages/DesignLibraryImageCrop"));
const types = ["image/png","image/jpeg","image/webp","image/gif","image/avif"];
const pasteHint = "الصق الصورة في خانة Ctrl+V، أو استخدم «لصق» من الهاتف.";

export function MarketImagePicker({disabled, busy, onSave, saveLabel="حفظ الصورة"}:{
  disabled:boolean; busy:boolean; onSave:(file:File)=>Promise<boolean>; saveLabel?:string;
}) {
  const input=useRef<HTMLInputElement>(null), paste=useRef<HTMLInputElement>(null);
  const generation=useRef(0), locked=useRef(false);
  const [original,setOriginal]=useState<File|null>(null), [file,setFile]=useState<File|null>(null);
  const [preview,setPreview]=useState<{file:File;url:string}|null>(null);
  const [crop,setCrop]=useState(false), [dragging,setDragging]=useState(false);
  const [error,setError]=useState("");
  const unavailable=disabled||busy;

  useEffect(()=>{
    if(!file){setPreview(null);return;}
    const url=URL.createObjectURL(file);
    setPreview({file,url});
    return ()=>URL.revokeObjectURL(url);
  },[file]);
  useEffect(()=>()=>{generation.current++;},[]);

  function choose(files:ArrayLike<File>|null){
    if(!files?.length||unavailable||locked.current)return;
    generation.current++;
    if(files.length!==1){setError("اختر صورة واحدة فقط.");return;}
    const next=files[0];
    if(!types.includes(next.type.toLowerCase())&&!(!next.type&&/\.gif$/i.test(next.name))){
      setError("اختر صورة JPG أو PNG أو WebP أو GIF أو AVIF.");return;
    }
    if(!next.size||next.size>12*1024*1024){setError("أقصى حجم للملف قبل الضغط 12 ميجابايت.");return;}
    setError("");setCrop(false);setOriginal(next);setFile(next);
  }
  async function clipboard(){
    if(unavailable||locked.current)return;
    const token=++generation.current;
    try {
      const items=await navigator.clipboard.read();
      if(token!==generation.current)return;
      const images=items.flatMap(item=>{
        const type=types.find(t=>item.types.includes(t));
        return type?[{item,type}]:[];
      });
      if(images.length!==1){
        paste.current?.focus();
        setError(images.length?"انسخ صورة واحدة فقط.":pasteHint);return;
      }
      const {item,type}=images[0], blob=await item.getType(type);
      if(token===generation.current)choose([new File([blob],"clipboard."+type.split("/")[1],{type})]);
    }catch{if(token===generation.current){paste.current?.focus();setError(pasteHint);}}
  }
  async function save(){
    if(!file||unavailable||locked.current)return;
    const token=++generation.current;
    locked.current=true;setError("");
    try {
      if(await onSave(file)&&token===generation.current){
        setFile(null);setOriginal(null);setCrop(false);
      }
    }finally{locked.current=false;}
  }

  return <div className="market-image-picker design-image-preview" onPaste={event=>{
    if(unavailable||locked.current)return;
    const data=event.clipboardData;
    const fromItems=Array.from(data.items).filter(i=>i.kind==="file"&&i.type.startsWith("image/"))
      .map(i=>i.getAsFile()).filter((i):i is File=>!!i);
    const images=fromItems.length?fromItems:Array.from(data.files).filter(f=>f.type.startsWith("image/"));
    if(images.length){event.preventDefault();choose(images);}
  }}>
    <input ref={input} type="file" accept={types.join(",")+",.gif"} hidden aria-label="اختر صورة للكرت"
      disabled={unavailable} onChange={event=>{choose(event.currentTarget.files);event.currentTarget.value="";}}/>
    <button type="button" className={`button button-secondary market-image-drop${dragging?" is-dragging":""}`}
      disabled={unavailable} onClick={()=>input.current?.click()}
      onDragOver={event=>{
        if(event.dataTransfer.types.includes("Files")){event.preventDefault();event.dataTransfer.dropEffect=unavailable?"none":"copy";if(!unavailable)setDragging(true);}
      }}
      onDragLeave={event=>{if(!(event.relatedTarget instanceof Node)||!event.currentTarget.contains(event.relatedTarget))setDragging(false);}}
      onDrop={event=>{event.preventDefault();setDragging(false);choose(event.dataTransfer.files);}}>
      <ImagePlus size={16} aria-hidden="true"/> {dragging?"أفلت الصورة هنا":"اسحب صورة هنا أو اختر ملفًا"}
    </button>
    <div className="market-image-picker-actions">
      <Button type="button" size="compact" variant="secondary" disabled={unavailable} onClick={()=>void clipboard()}>
        <ClipboardPaste size={15} aria-hidden="true"/> لصق الصورة
      </Button>
      <input ref={paste} placeholder="Ctrl+V" aria-label="لصق صورة باستخدام Ctrl+V" autoComplete="off"
        value="" onChange={()=>{}} disabled={unavailable}/>
    </div>
    {file&&preview?.file===file&&(crop?<Suspense fallback={<small role="status">جارٍ فتح أداة القص…</small>}>
      <Crop key={preview.url} src={preview.url} onCancel={()=>setCrop(false)} onCrop={blob=>{
        setFile(previous=>previous===file?new File([blob],"cropped.png",{type:"image/png"}):previous);setCrop(false);
      }}/>
    </Suspense>:<>
      <img src={preview.url} alt="معاينة الصورة المختارة" onError={()=>{
        setFile(null);setOriginal(null);setError("تعذّرت قراءة الصورة.");
      }}/>
      <div className="market-image-picker-actions">
        <Button type="button" size="compact" variant="secondary" disabled={unavailable} onClick={()=>setCrop(true)}>قص الصورة</Button>
        {original&&file!==original&&<Button type="button" size="compact" variant="secondary" disabled={unavailable}
          onClick={()=>setFile(original)}>استعادة الأصل</Button>}
        <Button type="button" size="compact" disabled={unavailable} onClick={()=>void save()}>{saveLabel}</Button>
      </div>
    </>)}
    {error&&<small role="alert" className="image-upload-error">{error}</small>}
  </div>;
}
