import {useRef,type ReactNode} from "react";
import "./WorkPanelItemRails.css";

/** Native touch scrolling; support dragging across the labels with a mouse, too. */
export function WorkPanelItemRail({label,variant,children}:{
  label:string;variant:"glossy"|"connected";children:ReactNode;
}){
  const drag=useRef<{id:number;x:number;scroll:number;moved:boolean}|null>(null);
  const suppressClick=useRef(false);
  return <div className={`work-panel-item-rail is-${variant}`} dir="rtl" role="group"
    aria-label={label} tabIndex={0}
    onKeyDown={event=>{
      if(event.target!==event.currentTarget||!["ArrowLeft","ArrowRight"].includes(event.key))return;
      event.preventDefault();
      event.currentTarget.scrollBy({left:event.key==="ArrowLeft"?-100:100});
    }}
    onPointerDown={event=>{
      suppressClick.current=false;
      const rail=event.currentTarget;
      if(event.pointerType!=="mouse"||event.button!==0||rail.scrollWidth<=rail.clientWidth+1)return;
      drag.current={id:event.pointerId,x:event.clientX,scroll:rail.scrollLeft,moved:false};
    }}
    onPointerMove={event=>{
      const active=drag.current;
      if(!active||active.id!==event.pointerId||!(event.buttons&1))return;
      const delta=event.clientX-active.x;
      if(!active.moved&&Math.abs(delta)<6)return;
      const rail=event.currentTarget;
      if(!active.moved){
        active.moved=true;
        suppressClick.current=true;
        rail.setPointerCapture(event.pointerId);
      }
      rail.scrollLeft=active.scroll-delta;
    }}
    onPointerLeave={()=>{if(!drag.current?.moved)drag.current=null;}}
    onPointerUp={()=>{drag.current=null;}}
    onPointerCancel={()=>{drag.current=null;}}
    onLostPointerCapture={()=>{drag.current=null;}}
    onClickCapture={event=>{
      if(suppressClick.current&&event.detail!==0){event.preventDefault();event.stopPropagation();}
      suppressClick.current=false;
    }}>
    <div className="work-panel-item-rail-track">{children}</div>
  </div>;
}
