import { useEffect, useRef, useState, type PointerEvent } from "react";
import { MapPin } from "lucide-react";
import { Dialog, Button } from "../ui";
import { formatMarketMapPoint, readMarketMapPoint, type MarketMapPoint } from "../../../../packages/contracts/src/market-address-map";

const tileSize = 256;
const limit = 85.051128;
const defaultView = { lat:15.55, lng:48.51 };
const tileOrigin = "https://tile.openstreetmap.org";
const initialZoom = 6;
const detailZoom = 14;
const sizeAt = (z:number) => tileSize * 2**z;
function project({lat,lng}:MarketMapPoint,z:number) {
  const size=sizeAt(z), a=lat*Math.PI/180;
  return {x:(lng+180)/360*size, y:(1-Math.asinh(Math.tan(a))/Math.PI)/2*size};
}
function unproject(x:number,y:number,z:number):MarketMapPoint {
  const size=sizeAt(z);
  return {lat:Math.max(-limit,Math.min(limit,Math.atan(Math.sinh(Math.PI*(1-2*y/size)))*180/Math.PI)),
    lng:((x/size*360%360)+360)%360-180};
}
const css={display:"flex", gap:".5rem", alignItems:"center",flexWrap:"wrap"} as const;
export default function MarketAddressMap({mode,point,address,onClose,onSave,busy,error}:{
  mode:"view"|"pick"; point:MarketMapPoint|null;address:string;onClose:()=>void;
  onSave:(value:string)=>void;busy:boolean;error:string;
}) {
  const pick=mode==="pick";
  const [center,setCenter]=useState(point??defaultView);
  const [pin,setPin]=useState<MarketMapPoint|null>(point);
  const [zoom,setZoom]=useState(point?16:initialZoom);
  const [coords,setCoords]=useState(point?formatMarketMapPoint(point):"");
  const [tileFailed,setTileFailed]=useState(false);
  const [box,setBox]=useState({width:0,height:0});
  const ref=useRef<HTMLDivElement>(null);
  const drag=useRef<{id:number;x:number;y:number}|null>(null);
  useEffect(()=>{
    if(!ref.current)return;
    const el=ref.current;
    const measure=()=>setBox({width:el.clientWidth,height:el.clientHeight});
    measure();
    const ro=new ResizeObserver(measure);ro.observe(el);return()=>ro.disconnect();
  },[]);
  const origin=project(center,zoom), w=box.width, h=box.height;
  const left=origin.x-w/2, top=origin.y-h/2;
  const tiles:{key:string;url:string;x:number;y:number}[]=[];
  const n=2**zoom;
  if(w&&h)for(let x=Math.floor(left/tileSize);x<=Math.floor((left+w-1)/tileSize);x++)
    for(let y=Math.max(0,Math.floor(top/tileSize));y<=Math.min(n-1,Math.floor((top+h-1)/tileSize));y++){
      const tx=((x%n)+n)%n;
      tiles.push({key:`${zoom}:${x}:${y}`,url:`${tileOrigin}/${zoom}/${tx}/${y}.png`,x:x*tileSize-left,y:y*tileSize-top});
    }
  function move(dx:number,dy:number){setCenter(unproject(origin.x+dx,origin.y+dy,zoom));}
  function place(p:MarketMapPoint) {
    setCenter(p);
    if(zoom<detailZoom){setZoom(Math.min(detailZoom,zoom+3));return;}
    setPin(p);setCoords(formatMarketMapPoint(p));
  }
  function finish(event:PointerEvent<HTMLDivElement>){
    const start=drag.current;drag.current=null;
    if(!start||start.id!==event.pointerId)return;
    const dx=event.clientX-start.x,dy=event.clientY-start.y;
    if(Math.abs(dx)+Math.abs(dy)>8){move(-dx,-dy);return;}
    if(pick&&!busy){
      const rect=event.currentTarget.getBoundingClientRect();
      place(unproject(left+event.clientX-rect.left,top+event.clientY-rect.top,zoom));
    }
  }
  const pinXY=pin?project(pin,zoom):null;
  const parsed=readMarketMapPoint(coords);
  return <Dialog open onClose={onClose} title={pick?"تحديد عنوان الكرت على الخريطة":"العنوان على الخريطة"}
    footer={pick?<Button type="button" disabled={busy||!parsed} onClick={()=>parsed&&onSave(formatMarketMapPoint(parsed))}>
      {busy?"جارٍ الحفظ…":"حفظ الموقع"}</Button>:undefined}>
    {address&&<p dir="auto">{address}</p>}
    <div style={css}>
      <Button type="button" size="compact" variant="secondary" aria-label="تكبير الخريطة" disabled={zoom>=19}
        onClick={()=>setZoom(z=>z+1)}>+</Button>
      <Button type="button" size="compact" variant="secondary" aria-label="تصغير الخريطة" disabled={zoom<=3}
        onClick={()=>setZoom(z=>z-1)}>−</Button>
      {pick&&<small>{zoom<detailZoom?"اضغط قرب العنوان لتكبير الخريطة.":"اضغط على موقع العنوان لتثبيت العلامة."}</small>}
    </div>
    <div ref={ref} tabIndex={0} role="region" aria-label="الخريطة. استخدم الأسهم للتحريك"
      dir="ltr" style={{height:"min(45vh, 320px)",marginBlock:".5rem",position:"relative",overflow:"hidden",touchAction:"none",background:"#dbe6e8",cursor:pick?"crosshair":"grab",userSelect:"none"}}
      onPointerDown={event=>{if(!event.isPrimary||event.button!==0)return;drag.current={id:event.pointerId,x:event.clientX,y:event.clientY};event.currentTarget.setPointerCapture(event.pointerId);}}
      onPointerUp={finish} onPointerCancel={()=>{drag.current=null;}}
      onKeyDown={event=>{const offset:Record<string,[number,number]>={ArrowUp:[0,-80],ArrowDown:[0,80],ArrowLeft:[-80,0],ArrowRight:[80,0]};
        if(offset[event.key]){event.preventDefault();move(...offset[event.key]!);}
        else if(event.key==="Enter"&&pick&&!busy){event.preventDefault();place(center);}
      }}>
      {tiles.map(tile=><img key={tile.key} src={tile.url} alt="" draggable={false} referrerPolicy="origin"
        onError={()=>setTileFailed(true)} style={{position:"absolute",left:tile.x,top:tile.y,width:tileSize,height:tileSize,maxWidth:"none",pointerEvents:"none"}}/>)}
      {pinXY&&<MapPin aria-label="الموقع المحدد" size={30} fill="#e53b28" color="#fff"
        style={{position:"absolute",left:pinXY.x-left-15,top:pinXY.y-top-29,pointerEvents:"none"}}/>}
    </div>
    <div style={css}>
      <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a>
      {pin&&<a href={`https://www.openstreetmap.org/?mlat=${pin.lat}&mlon=${pin.lng}#map=17/${pin.lat}/${pin.lng}`}
        target="_blank" rel="noopener noreferrer">فتح في صفحة منفصلة</a>}
    </div>
    {tileFailed&&<p role="status">تعذر تحميل بعض أجزاء الخريطة. تحقق من الاتصال.</p>}
    {pick&&<label style={{display:"block",marginBlock:".5rem"}}>إحداثيات الموقع
      <input dir="ltr" aria-label="إحداثيات الموقع" placeholder="15.3694,44.1910" value={coords} disabled={busy}
        onChange={event=>{const value=event.target.value.slice(0,48);setCoords(value);const p=readMarketMapPoint(value);if(p){setPin(p);setCenter(p);setZoom(16);}}}/>
    </label>}
    {error&&<p role="alert">{error}</p>}
  </Dialog>;
}
