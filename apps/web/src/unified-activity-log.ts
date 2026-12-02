export type LogCursor={at:string;id:string};
export type LogSource="activity"|"audit";
export type LogChange={field:string;before:string|null;after:string|null};
export type LogRow={
  id:string; at:string; actor:string; anonymous:boolean;
  source:LogSource; action:string; context:string; auditId?:string; browser?:string; browserCode?:string; eventId?:string; targetType?:string; targetId?:number|null; changes?:LogChange[];
};
type Stream={cursor:LogCursor|null;buffer:LogRow[];exhausted:boolean};
export type MergeState=Record<LogSource,Stream>;
export type LogPage={rows:LogRow[];next:MergeState|null};
export type Audience="all"|"registered"|"visitors";
export const logPageSize=30;
export const initialMergeState=(audience:Audience):MergeState=>({
  activity:{cursor:null,buffer:[],exhausted:false},
  audit:{cursor:null,buffer:[],exhausted:audience==="visitors"},
});
const canonical=(value:string)=>value.replace(/(?:\.(\d+))?Z$/,(_,sub:string|undefined)=>"."+((sub??"").padEnd(6,"0"))+"Z");
export function goesFirst(left:LogRow,right:LogRow){
  const a=canonical(left.at),b=canonical(right.at);
  return a>b || (a===b && left.source==="audit");
}
export async function mergeLogPage(state:MergeState,audience:Audience,load:(source:LogSource,cursor:LogCursor|null)=>Promise<{rows:LogRow[];nextCursor:LogCursor|null}>):Promise<LogPage>{
  const next:MergeState={
    audit:{...state.audit,buffer:[...state.audit.buffer]},
    activity:{...state.activity,buffer:[...state.activity.buffer]},
  };
  const rows:LogRow[]=[];
  // Bound guest-only scanning. If older pages may still contain events,
  // return the cursor instead of pretending the current search is exhausted.
  let requests=0;
  while(rows.length<logPageSize){
    const need=(["activity","audit"] as const).filter(s=>!next[s].exhausted&&next[s].buffer.length===0);
    if(need.length){
      if(requests+need.length>6)break;
      requests+=need.length;
      await Promise.all(need.map(async source=>{
        const s=next[source],r=await load(source,s.cursor);
        s.cursor=r.nextCursor;s.exhausted=!s.cursor;
        s.buffer=r.rows.filter(row=>audience==="all"||(audience==="visitors"?row.anonymous:!row.anonymous));
      }));
      // A filtered-out upstream page needs to be scanned further before
      // choosing from the other stream, to preserve global chronology.
      continue;
    }
    const a=next.audit.buffer[0],b=next.activity.buffer[0];
    if(!a&&!b)break;
    const source=!b||(a&&goesFirst(a,b))?"audit":"activity";
    rows.push(next[source].buffer.shift()!);
  }
  const hasMore=Object.values(next).some(s=>!s.exhausted||s.buffer.length>0);
  return {rows,next:hasMore?next:null};
}
