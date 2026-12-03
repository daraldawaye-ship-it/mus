import type { Pool, QueryResultRow } from "pg";
import type { Request, Response, NextFunction, Router } from "express";
import { readFile } from "node:fs/promises";
import { marketTypes } from "../../../../packages/contracts/src/medicine-market.ts";
import type { MarketGatewayOptions } from "./gateway.ts";
import { agentShareImageWidth, agentShareImageHeight } from "./image-variants.ts";
import { marketPages, signMarketRequest } from "./transport.ts";

export const sitemapSpan = 5000;
const maxCardId = 2147483647;
const labels: Record<string, string> = {
  medicine:"صنف دوائي", composition:"تركيب دوائي", agent:"وكيل أدوية في اليمن",
  manufacturer:"شركة مصنّعة", "scientific-name":"اسم علمي", "drug-classification":"تصنيف دوائي",
  "dosage-form":"شكل صيدلاني", pharmacy:"صيدلية", wholesaler:"محل جملة", doctor:"طبيب",
  hospital:"مستشفى أو مركز طبي", clinic:"عيادة أو مركز طبي", college:"جهة تعليمية", question:"سؤال صيدلاني",
};
const kinds = marketTypes.map(x => x.key).filter(k => Object.hasOwn(labels,k));
const available = "status='published' AND NOT archived";
const eligible = available + " AND kind=ANY($1::text[]) AND btrim(name)<>''";
const cardRows = "SELECT id,kind,name,data FROM medicine_market_cards";
type Data = Record<string, unknown>;
type Link = { id:number; name:string; label:string };
export type PublicMarketCard = { title:string; description:string; image:string|null; shareImage?:string; links:Link[] };
export type Discovery = { high:number } | { ids:number[] } | PublicMarketCard | null;
type Projection = (row:QueryResultRow) => Data;
const text = (s:unknown, cap=150) => typeof s==="string" ? s.replace(/[\u0000-\u001f\u007f]/g," ").replace(/\s+/g," ").trim().slice(0,cap) : "";
const esc = (s:string) => s.replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch] ?? ch));
const asId = (v:unknown) => {
  if ((typeof v!=="string" && typeof v!=="number") || !/^[1-9]\d{0,9}$/.test(String(v))) return 0;
  const n=Number(v); return n<=maxCardId ? n : 0;
};
const key = (s:string) => s.normalize("NFKC").toLowerCase().replace(/[أإآٱ]/g,"ا").replace(/[^\p{L}\p{N}]+/gu," ").trim();
const dup = (title:string, value:string) => !value || ` ${key(title)} `.includes(` ${key(value)} `);
const validImage = (v:unknown) => typeof v === "string" && (
  /^\/api\/medicine-market\/images\/[0-9a-f-]{36}$/i.test(v) ||
  (/^https:\/\//i.test(v) && (()=>{ try { const u=new URL(v); return !u.username&&!u.password&&!u.hash; } catch { return false; } })())
) ? v : null;
export const publicCardPath = (id:number) => `/medicine-market?card=${id}`;
const sectionTitle = (n:unknown, what:string) => typeof n==="number" && Number.isSafeInteger(n) && n>0 ? `${n} ${what}` : "";
export async function readPublicDiscovery(
  pool:Pick<Pool,"query">, resource:string, value:number, project:Projection, statistics:boolean,
):Promise<Discovery> {
  if(resource==="index") {
    const r=await pool.query<{id:number}>(`SELECT id FROM medicine_market_cards WHERE ${eligible} ORDER BY id DESC LIMIT 1`,[kinds]);
    return {high:r.rows[0]?.id??0};
  }
  if(resource==="sitemap") {
    if(!Number.isSafeInteger(value)||value<1||value>Math.ceil(maxCardId/sitemapSpan))return null;
    const low=(value-1)*sitemapSpan, high=Math.min(value*sitemapSpan,maxCardId);
    const r=await pool.query<{id:number}>(`SELECT id FROM medicine_market_cards WHERE ${eligible} AND id>$2 AND id<=$3 ORDER BY id`,[kinds,low,high]);
    return {ids:r.rows.map(x=>x.id)};
  }
  if(resource!=="card"||!asId(value))return null;
  const r=await pool.query(`${cardRows} WHERE ${eligible} AND id=$2`,[kinds,value]);
  const row=r.rows[0]; if(!row) return null;
  const d=project(row), title=row.name as string, kind=row.kind as string;
  const relKeys:Record<string,string>={compositionId:"التركيب",dosageFormId:"الشكل",drugClassificationId:"التصنيف",manufacturerId:"المصنّع",agentId:"الوكيل"};
  const relationKind:Record<string,string>={compositionId:"composition",dosageFormId:"dosage-form",drugClassificationId:"drug-classification",manufacturerId:"manufacturer",agentId:"agent"};
  const ingredientIds=(v:unknown):number[]=>Array.isArray(v)?v.slice(0,16).map(x=>asId(x?.scientificId)).filter(Boolean):[];
  const ids=[...new Set([...Object.keys(relKeys).map(k=>asId(d[k])),...ingredientIds(d.ingredients)].filter(Boolean))];
  const refs=ids.length?(await pool.query(`${cardRows} WHERE ${available} AND id=ANY($1::int[])`,[ids])).rows:[];
  const rel=(field:string) => refs.find(x=>x.id===asId(d[field])&&x.kind===relationKind[field]);
  const links:Link[]=Object.keys(relKeys).flatMap(field=>{const c=kind==="medicine"&&field==="drugClassificationId"?undefined:rel(field);return c ? [{id:c.id,name:text(c.name),label:relKeys[field]}] : [];});
  const composition=rel("compositionId"), compositionData=composition?project(composition):undefined;
  const ingredientData=compositionData?.ingredients??d.ingredients;
  // The product inherits the public classification of its linked composition.
  // Read the source live and never resolve links through hidden or archived cards.
  const classificationId=kind==="medicine"?asId(compositionData?.drugClassificationId):0;
  const needed=[...new Set([...ingredientIds(ingredientData),classificationId])]
    .filter(id=>id&&!refs.some(x=>x.id===id));
  if(needed.length) refs.push(...(await pool.query(`${cardRows} WHERE ${available} AND kind IN ('scientific-name','drug-classification') AND id=ANY($1::int[])`,[needed])).rows);
  const classification=kind==="medicine"
    ? refs.find(x=>x.id===classificationId&&x.kind==="drug-classification")
    : rel("drugClassificationId");
  if(classification&&!links.some(link=>link.id===classification.id))
    links.push({id:classification.id,name:text(classification.name),label:"التصنيف"});
  const ingredients=Array.isArray(ingredientData)?ingredientData.slice(0,16).flatMap(x=>{
    const c=refs.find(q=>q.id===asId(x?.scientificId)&&q.kind==="scientific-name");
    if(!c)return [];
    if(!links.some(l=>l.id===c.id))links.push({id:c.id,name:text(c.name),label:"المادة الفعالة"});
    const strength=text(x.strength,20), unit=text(x.unit,14), denom=text(x.denominator,20), denomUnit=text(x.denominatorUnit,14);
    return [[text(c.name,65),strength&&unit?`${strength} ${unit}`:"",denom&&denomUnit?`/ ${denom} ${denomUnit}`:""].filter(Boolean).join(" ")];
  }):[];
  const cityCode=text(d.cityCode,45);
  const city=statistics&&cityCode&&/^[\p{L}\p{N}_.:-]+$/u.test(cityCode) ? (await pool.query<{name:string}>(
    "SELECT name FROM market_reference_entries WHERE kind='city' AND code=$1 LIMIT 1",[cityCode])).rows[0]?.name : "";
  const showCounts=["agent","manufacturer","composition","scientific-name"].includes(kind);
  const counts=statistics&&showCounts?(await pool.query("SELECT relations FROM market_card_statistics WHERE card_id=$1",[value])).rows[0]?.relations??{}:{};
  const lines:string[]=[];
  const add=(v:unknown,label="")=>{const s=text(v);if(!dup(title,s)&&!lines.some(x=>key(x)===key(s)))lines.push(label?`${label}: ${s}`:s);};
  if(kind==="medicine") {
    add(d.productDetails,"تفاصيل الصنف");
    add(composition?.name||ingredients.join(" + "),"التركيب");
    add(classification?.name,"التصنيف");
    if(composition)add(ingredients.join(" + "),"المكونات");
    add(rel("manufacturerId")?.name,"المصنّع"); add(rel("agentId")?.name,"الوكيل");
    add(rel("dosageFormId")?.name,"الشكل"); add(d.englishName);
  } else if(kind==="composition") {
    add(classification?.name,"التصنيف");
    add(ingredients.join(" + "),"المكونات"); add(rel("dosageFormId")?.name,"الشكل");
    add(d.compositionDescription,"وصف التركيب");
    add(sectionTitle(counts.medicines,"صنفًا مرتبطًا"));
  } else if(kind==="agent"||kind==="manufacturer") {
    add(labels[kind]); add(kind==="manufacturer"?d.country:city,kind==="manufacturer"?"بلد التصنيع":"المدينة");
    add(rel("agentId")?.name,"الوكيل في اليمن"); add(sectionTitle(counts.manufacturers,"شركة مصنّعة")); add(sectionTitle(counts.medicines,"صنفًا مرتبطًا"));
  } else if(["scientific-name","drug-classification","dosage-form"].includes(kind)) {
    add(labels[kind]); add(d.englishName); add(sectionTitle(counts.compositions,"تركيبًا مرتبطًا")); add(sectionTitle(counts.medicines,"صنفًا مرتبطًا"));
  } else {
    add(labels[kind]); add(d.specialty,"التخصص"); add(city,"المدينة");
    // Do not export free-text addresses, notes, contact data or unreviewed comments.
  }
  const image=kind==="doctor"?null:validImage(d.image);
  const shareImage=kind==="agent"&&image?.startsWith("/api/medicine-market/images/") ? `${image}?variant=share` : undefined;
  return {title,description:lines.join("؛ ").slice(0,280)||labels[kind]!,image,shareImage,links};
}

export function publicCardHtml(shell:string, origin:string, id:number, card:PublicMarketCard) {
  const url=origin+publicCardPath(id), imageUrl=card.image?new URL(card.image,origin).href:origin+"/site-icon-512.png";
  const shareImageUrl=card.shareImage?new URL(card.shareImage,origin).href:imageUrl;
  const meta=(attr:string,k:string,v:string)=>`<meta ${attr}="${k}" content="${esc(v)}" />`;
  const tags=[
    `<title>${esc(card.title)}</title>`,`<link rel="canonical" href="${esc(url)}" />`,
    meta("name","description",card.description),meta("property","og:type","website"),
    meta("property","og:title",card.title),meta("property","og:description",card.description),
    meta("property","og:image",shareImageUrl),
    ...(card.shareImage?[
      meta("property","og:image:type","image/webp"),
      meta("property","og:image:width",String(agentShareImageWidth)),
      meta("property","og:image:height",String(agentShareImageHeight)),
      meta("name","twitter:card","summary_large_image"),
      meta("name","twitter:image",shareImageUrl),
    ]:[]),
    meta("property","og:url",url),
    meta("name","robots","max-image-preview:large")
  ].join("\n");
  const links=card.links.map(x=>`<li>${esc(x.label)}: <a href="${publicCardPath(x.id)}">${esc(x.name)}</a></li>`).join("");
  // React supplies its own photo; avoid downloading the original before it mounts.
  const markup=`<main lang="ar" dir="rtl"><h1>${esc(card.title)}</h1><p>${esc(card.description)}</p>${card.image?`<noscript><img src="${esc(imageUrl)}" alt="${esc(card.title)}" width="240" loading="lazy" /></noscript>`:""}${links?`<ul>${links}</ul>`:""}<a href="/medicine-market">سوق الأدوية الرئيسي</a></main>`;
  return shell.replace(/<title>[^]*?<\/title>/i,()=>tags).replace(/(<div id="root">)\s*(<\/div>)/,(_m,a,b)=>a+markup+b);
}
const mapPath=(n:number)=>`/sitemap-market-${n}.xml`;
export function sitemapXml(origin:string, value:{high:number}|{ids:number[]}) {
  const root="high" in value?"sitemapindex":"urlset";
  const xml="high" in value
    ? Array.from({length:Math.min(50000,Math.ceil(value.high/sitemapSpan))},(_,i)=>`<sitemap><loc>${esc(origin+mapPath(i+1))}</loc></sitemap>`).join("")
    : value.ids.map(id=>`<url><loc>${esc(origin+publicCardPath(id))}</loc></url>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${xml}</${root}>`;
}

export function mountPublicDiscovery(app:Pick<Router,"get">, origin:string, shellPath:string,
  gatePool:Pick<Pool,"query">, options:MarketGatewayOptions|undefined, embedded:(r:string,n:number)=>Promise<Discovery>) {
  let active=0, cachedShell:Promise<string>|undefined;
  const readShell=()=>cachedShell??=readFile(shellPath,"utf8").catch(error=>{cachedShell=undefined;throw error;});
  const read=async (resource:string, value:number) => {
    if(active>=2 || process.env.MARKET_MAINTENANCE==="1")throw Error("market discovery unavailable");
    active++;
    try {
      const flags=await gatePool.query<{page_key:typeof marketPages[number]}>("SELECT page_key FROM page_settings WHERE company_id IS NULL AND page_key=ANY($1::text[]) AND NOT enabled",[marketPages]);
      if(flags.rows.some(x=>x.page_key==="public.medicine-market"))return null;
      if(!options)return await embedded(resource,value);
      const path=`/api/medicine-market/discovery/${resource}/${value}`;
      const upstream=await fetch(new URL(path,options.url),{headers:signMarketRequest(options.secret,"GET",path,null,flags.rows.map(x=>x.page_key),""),signal:AbortSignal.timeout(1100),redirect:"error"});
      if(upstream.status===404)return null;
      if(!upstream.ok)throw Error("market discovery upstream unavailable");
      return await upstream.json() as Discovery;
    } finally {active--;}
  };
  app.get("/robots.txt",(_req,res)=>{
    res.type("text/plain").send(`User-agent: *\nDisallow: /\nAllow: /$\nAllow: /medicine-market$\nAllow: /medicine-market?card=\nAllow: /assets/\nAllow: /site-icon\nAllow: /api/medicine-market/images/\nAllow: /sitemap\nSitemap: ${origin}/sitemap.xml\n`);
  });
  const map=async (req:Request,res:Response)=>{
    const match=/^\/sitemap-market-([1-9]\d{0,5})\.xml$/.exec(req.path);
    const resource=match?"sitemap":"index", value=match?Number(match[1]):0;
    if(req.path!=="/sitemap.xml"&&!match){res.status(404).end();return;}
    try {
      const r=await read(resource,value);
      if(!r||!("ids" in r||"high" in r)){res.status(404).end();return;}
      res.set("Cache-Control","public, max-age=60").type("application/xml").send(sitemapXml(origin,r));
    } catch { res.status(503).set("Retry-After","10").end(); }
  };
  app.get(["/sitemap.xml",/^\/sitemap-market-[1-9]\d{0,5}\.xml$/],map);
  app.get(["/","/medicine-market"],async (req:Request,res:Response,next:NextFunction)=>{
    if(req.query.card===undefined)return next(); // Normal start page and offline shell unchanged.
    const id=asId(req.query.card);
    try {
      const card=id?await read("card",id):null;
      if(!card||!("title" in card)){res.set("X-Robots-Tag","noindex");return next();}
      res.set("Cache-Control","no-store").type("html").send(publicCardHtml(await readShell(),origin,id,card));
    } catch {
      // A transient preview failure must not tell crawlers to remove a live
      // result. Keep the same SPA shell available while the server retries.
      try { res.status(503).set("Retry-After","10").set("Cache-Control","no-store").type("html").send(await readShell()); }
      catch { next(); }
    }
  });
}
