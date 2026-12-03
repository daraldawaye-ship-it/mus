import { getStagedImageAsset, stageImageAssets, stagingImageAssetsSchema } from "./market-staging-image-assets.ts";
import { listMarketImageLabels, marketImageLabelBatchSchema, saveMarketImageLabels } from "./market-image-labels.ts";
import { imageNameMatchSchema, matchImageNamesEasy } from "./market-image-name-match.ts";
import { intakeMedaweeItems, listMedaweeItems, medaweeItemBatchSchema, medaweeItemListSchema, medaweeItemReviewBatchSchema, reviewMedaweeItems } from "./market-medawee-items.ts";
import { stagingAppendSchema, appendStagingRows } from "./staging-append.ts";
import { applyStagingSalePrices, stagingPricesSchema } from "./market-staging-prices.ts";
import { Router } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import type { MarketAccess } from "./routes-medicine-market.ts";
import { arabizeMarketName, normalizedArabicSearch } from "./market-arabic-names.ts";
import { sabaImportSchema, unpackSabaRows, importSabaCatalog } from "./market-saba-catalog.ts";
import { handler, parse } from "./http.ts";
import { deny, HttpError, missing } from "./errors.ts";
import { transaction } from "./db.ts";

export function stagingUrl(value: string): boolean {
  try { const u = new URL(value); return u.protocol === "https:" && !u.username && !u.password && !u.port && !u.hash && /^sdmntpr[a-z0-9]+\.oaiusercontent\.com$/.test(u.hostname) && /^\/files\/[a-zA-Z0-9-]+\/raw$/.test(u.pathname); } catch { return false; }
}
const inlineStagingBase64Limit = 60 * 1024;
const inlineStagingExpandedLimit = 2 * 1024 * 1024;
export const stagingImportSchema = z.object({
  idempotencyKey: z.string().uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  url: z.string().max(5000).refine(stagingUrl).optional(),
  gzipBase64: z.string().min(4).max(inlineStagingBase64Limit)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .refine(s=>Buffer.from(s,"base64").toString("base64")===s).optional(),
}).strict().refine(v=>!!v.url!==!!v.gzipBase64,"Provide exactly one import transport");
const imageFilenameSection = "أسماء الصور";
export const imageFilenameColumns = ["اسم الملف","الاسم عربي من الملف","الاسم عربي من الموقع","معرف الصنف من الموقع","حالة السجل","اسم الملف المضغوط"] as const;
const cleanFilename = z.string().min(1).max(600).refine(s => Array.from(s).every(c => c.charCodeAt(0)>=32 && c.charCodeAt(0)!==127));
export const imageFilenameBatchSchema = z.object({
  archiveName: cleanFilename.refine(s => /\.zip$/i.test(s) && !/[\\/]/.test(s)),
  archiveDriveId: z.string().regex(/^[a-zA-Z0-9_-]{8,150}$/),
  modifiedAt: z.string().datetime().optional(),
  entries: z.array(z.object({
    filename: cleanFilename.refine(s => /\.(webp|jpe?g|png|avif|gif|bmp|tiff?|svg|heic|heif|jfif|ico)$/i.test(s)),
    sourceArabicName: cleanFilename.optional(),
  }).strict()).min(1).max(1000),
}).strict().refine(b => new Set(b.entries.map(e => e.filename)).size===b.entries.length, "أسماء الملفات مكررة");

const medaweeAgentUrl = z.string().trim().max(1200)
  .regex(/^https:\/\/medawee\.com\/medicines\/entity\/agent\/[a-f0-9]{24}(?:\/[^\s/?#]+)?$/);
const medaweeManufacturerName = z.string().trim().min(1).max(180);
export const medaweeAgentBatchSchema = z.object({
  entries: z.array(z.object({
    agentName: z.string().trim().min(1).max(180),
    manufacturerName: medaweeManufacturerName,
    agentUrl: medaweeAgentUrl,
  }).strict()).min(1).max(30),
}).strict();
const medaweeCardId = z.number().int().positive().max(2147483647);
const medaweeAgentLinkSchema = z.object({
  manufacturerCardId: medaweeCardId,
  agentCardId: medaweeCardId,
}).strict();
export const medaweeManufacturerVerificationSchema = z.object({
  entries: z.array(z.object({
    agentUrl: medaweeAgentUrl,
    manufacturerName: medaweeManufacturerName,
    expectedRevision: z.number().int().nonnegative().max(2147483646),
    manufacturerVerified: z.boolean(),
    agentLink: medaweeAgentLinkSchema.nullable().optional(),
  }).strict()).min(1).max(50),
}).strict();

const medaweeMarketLink = `
  FROM medicine_market_cards AS manufacturer
  JOIN medicine_market_cards AS agent ON manufacturer.data->>'agentId' = agent.id::text
  WHERE manufacturer.kind='manufacturer' AND manufacturer.status='published' AND NOT manufacturer.archived
    AND agent.kind='agent' AND agent.status='published' AND NOT agent.archived`;

function selectMedaweeAgents(source: "medawee_agent_manufacturers_staging" | "updated") {
  return `SELECT staging.agent_name AS "agentName",
    staging.manufacturer_name AS "manufacturerName", staging.agent_url AS "agentUrl",
    staging.completion_status AS "completionStatus", staging.revision,
    staging.manufacturer_verified AS "manufacturerVerified",
    staging.linked_manufacturer_card_id AS "linkedManufacturerCardId",
    staging.linked_agent_card_id AS "linkedAgentCardId",
    link.confirmed AS "manufacturerAgentLinked",
    link.duplicate_agent AS "duplicateAgent",
    CASE WHEN link.confirmed THEN 'تم التأكد من الإضافة فقط _ تم ربط المصنع بالوكيل'
         WHEN link.duplicate_agent THEN 'وكيل مكرر'
         WHEN staging.manufacturer_verified THEN 'تم التأكد من الإضافة فقط'
         ELSE '' END AS "manufacturerVerificationLabel"
    FROM ${source} AS staging
    CROSS JOIN LATERAL (
      SELECT staging.manufacturer_verified AND EXISTS (
        SELECT 1 ${medaweeMarketLink}
          AND manufacturer.id=staging.linked_manufacturer_card_id
          AND agent.id=staging.linked_agent_card_id
      ) AS confirmed,
      EXISTS (
        SELECT 1 FROM medawee_agent_manufacturers_staging AS other
          WHERE other.manufacturer_name=staging.manufacturer_name
            AND other.agent_url<>staging.agent_url
      ) AS duplicate_agent
    ) AS link`;
}

const bulkMedicinePromotionSchema = z.object({ idempotencyKey: z.string().uuid() }).strict();
const followupField = z.string().trim().min(1).max(80);
const followupCardRef = z.object({
  kind: z.enum(["medicine","composition","scientific-name","dosage-form","pharmacy","wholesaler","agent","manufacturer","doctor","hospital","clinic","college"]),
  id: z.number().int().positive(),
}).strict();
const followupEntrySchema = z.object({
  section: z.string().trim().min(1).max(500),
  position: z.number().int().positive(),
  status: z.enum(["partial","complete"]),
  completedFields: z.array(followupField).max(40).default([]),
  remainingFields: z.array(followupField).max(40).default([]),
  cardRefs: z.array(followupCardRef).max(40).default([]),
  notes: z.string().trim().max(2000).default(""),
  expectedRevision: z.number().int().nonnegative(),
}).strict().refine(x=>x.status!=="complete" || x.remainingFields.length===0,
  "لا يمكن إنهاء متابعة سجل مع وجود حقول ما زالت معلقة");
export const followupBatchSchema = z.object({
  entries: z.array(followupEntrySchema).min(1).max(50),
}).strict();
export const mcpBodySchemas = { imageFilenameBatchSchema, stagingAppendSchema, stagingImportSchema, bulkMedicinePromotionSchema, sabaImportSchema, followupBatchSchema };
const sourceSchema = z.object({type:z.literal("source"),key:z.string().min(1).max(150),filename:z.string().max(500),driveId:z.string().min(1).max(200),modifiedAt:z.string().max(100),sha256:z.string().regex(/^[a-f0-9]{64}$/),byteSize:z.number().int().min(0).max(100000000),rowCount:z.number().int().min(0).max(500000),metadata:z.record(z.string(),z.unknown())}).strict();
const rowSchema = z.object({type:z.literal("row"),section:z.string().max(500),position:z.number().int().positive(),payload:z.string().max(4000000)}).strict();
const chunkSchema = z.object({type:z.literal("chunk"),index:z.number().int().min(0),data:z.string().max(400000).regex(/^[A-Za-z0-9+/]*={0,2}$/)}).strict();
const endSchema = z.object({type:z.literal("end")}).strict();
const lineSchema = z.discriminatedUnion("type",[sourceSchema,rowSchema,chunkSchema,endSchema]);

// One SQL transaction: malformed/partial input never leaves a partially accepted source.
export async function loadStagingLines(db: PoolClient, jobId: string, lines: AsyncIterable<string>) {
  let current: {id:string; expected:z.infer<typeof sourceSchema>; hash:ReturnType<typeof createHash>; bytes:number; chunks:number; rows:number} | undefined;
  let pending: z.infer<typeof rowSchema>[] = [], count = 0, pendingBytes = 0;
  async function flush() {
    if (!pending.length || !current) return;
    await db.query("INSERT INTO market_import_rows(source_id,section,position,payload_text,payload) SELECT $1,r.section,r.position,r.payload,r.payload::jsonb FROM jsonb_to_recordset($2::jsonb) AS r(section text,position integer,payload text)",[current.id,JSON.stringify(pending)]);
    pending=[];pendingBytes=0;
  }
  for await (const line of lines) {
    if (line.length > 5000000 || !line) throw new Error("invalid_line");
    const v = lineSchema.parse(JSON.parse(line));
    if (v.type === "source") {
      if (current || ++count > 100) throw new Error("source_order");
      const r=await db.query("INSERT INTO market_import_sources(job_id,source_key,filename,drive_id,modified_at,sha256,byte_size,row_count,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",[jobId,v.key,v.filename,v.driveId,v.modifiedAt,v.sha256,v.byteSize,v.rowCount,JSON.stringify(v.metadata)]);
      current={id:String(r.rows[0].id),expected:v,hash:createHash("sha256"),bytes:0,chunks:0,rows:0};
    } else if (!current) throw new Error("missing_source");
    else if (v.type === "chunk") {
      if (v.index!==current.chunks++ || current.rows) throw new Error("chunk_order");
      const bytes=Buffer.from(v.data,"base64");
      if(bytes.toString("base64")!==v.data)throw new Error("base64");
      current.bytes+=bytes.length;if(current.bytes>current.expected.byteSize)throw new Error("source_size");current.hash.update(bytes);
      await db.query("INSERT INTO market_import_chunks(source_id,chunk_index,data) VALUES($1,$2,$3)",[current.id,v.index,bytes]);
    } else if (v.type === "row") {
      if(++current.rows>current.expected.rowCount)throw new Error("row_count");
      pending.push(v);pendingBytes+=Buffer.byteLength(v.payload);
      if(pending.length>=250 || pendingBytes>=1000000)await flush();
    } else {
      await flush();
      if(current.rows!==current.expected.rowCount || current.bytes!==current.expected.byteSize || current.hash.digest("hex")!==current.expected.sha256)throw new Error("source_integrity");
      current=undefined;
    }
  }
  if(current || !count)throw new Error("incomplete_bundle");
}

async function receiveBundle(db:PoolClient, input:z.infer<typeof stagingImportSchema>) {
  const dir=await mkdtemp(join(tmpdir(),"market-staging-")), path=join(dir,"bundle.ndjson");
  let inTransaction=false;
  try {
    let stream:Readable;
    if (input.gzipBase64) {
      stream=Readable.from([Buffer.from(input.gzipBase64,"base64")]);
    } else {
      const response=await fetch(input.url!,{redirect:"error",signal:AbortSignal.timeout(180000)});
      if(!response.ok || !response.body)throw new Error("download_failed");
      stream=Readable.fromWeb(response.body as never);
    }
    const expandedLimit=input.gzipBase64?inlineStagingExpandedLimit:300000000;
    const hash=createHash("sha256");let bytes=0,compressed=0;
    const boundCompressed=new Transform({transform(chunk,_encoding,callback){compressed+=chunk.length;callback(compressed>100000000?new Error("compressed_limit"):null,chunk);}});
    const bound=new Transform({transform(chunk,_encoding,callback){bytes+=chunk.length;hash.update(chunk);callback(bytes>expandedLimit?new Error("expanded_limit"):null,chunk);}});
    await pipeline(stream,boundCompressed,createGunzip(),bound,createWriteStream(path));
    if(hash.digest("hex")!==input.sha256)throw new Error("bundle_hash");
    await db.query("BEGIN");inTransaction=true;
    await db.query("SET LOCAL statement_timeout='30s'");
    await loadStagingLines(db,input.idempotencyKey,createInterface({input:createReadStream(path),crlfDelay:Infinity}));
    await db.query("UPDATE market_import_jobs SET status='complete',error_code=NULL,updated_at=now() WHERE id=$1",[input.idempotencyKey]);
    await db.query("COMMIT");inTransaction=false;
  } catch {
    if(inTransaction)await db.query("ROLLBACK");
    await db.query("UPDATE market_import_jobs SET status='failed',error_code='import_failed',updated_at=now() WHERE id=$1",[input.idempotencyKey]);
  } finally { await rm(dir,{recursive:true,force:true}); }
}


const stagedMedicineName = (name: string) => name.normalize("NFKC").replace(/\s+/g, " ").trim();
const stagedMedicineKey = (name: string) => name.normalize("NFKC")
  .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
  .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي")
  .replace(/\s+/g, " ").trim().toLowerCase();

/** The whole promotion commits once; failures roll back all cards and the archival. */
async function promoteStagedMedicines(pool: Pool, sourceId: number, runId: string, actorId: number, actorName: string) {
  const db = await pool.connect();
  let inTransaction = false;
  try {
    await db.query("BEGIN"); inTransaction = true;
    await db.query("SET LOCAL statement_timeout='180s'");
    await db.query("SELECT pg_advisory_xact_lock(714390218)");
    const result = await db.query<{position: number; name: string | null}>(
      "SELECT position,(SELECT c->>'value' FROM jsonb_array_elements(payload->'cells') AS c WHERE c->>'column'='1' LIMIT 1) AS name FROM market_import_rows WHERE source_id=$1 AND section='ورقة1' ORDER BY position",
      [sourceId],
    );
    const unique = new Map<string, {name:string; normalized:string; position:number; idempotency_key:string}>();
    let skipped = 0, repeatedSource = 0, arabicNames = 0;
    for (const row of result.rows) {
      const name = typeof row.name === "string" ? stagedMedicineName(row.name) : "";
      const normalized = stagedMedicineKey(name);
      if (row.position === 1 || !name || name.length > 300 || name.includes("\u0000") || !normalized || normalized.length > 300) { skipped++; continue; }
      if (unique.has(normalized)) { repeatedSource++; continue; }
      if (/[\u0600-\u06FF]/.test(name)) arabicNames++;
      unique.set(normalized, {name, normalized, position:row.position, idempotency_key:randomUUID()});
    }
    let inserted = 0;
    const prepared = [...unique.values()];
    for (let start = 0; start < prepared.length; start += 2500) {
      const chunk = prepared.slice(start, start + 2500);
      const added = await db.query(
        "INSERT INTO medicine_market_cards(kind,name,normalized_name,data,status,created_by,idempotency_key) " +
        "SELECT 'medicine',x.name,x.normalized,jsonb_build_object('englishName',x.name,'importSourceId',$3::bigint,'importSourcePosition',x.position)," +
        "'published',$2::integer,x.idempotency_key::uuid " +
        "FROM jsonb_to_recordset($1::jsonb) AS x(name text,normalized text,position integer,idempotency_key text) " +
        "ON CONFLICT DO NOTHING RETURNING id",
        [JSON.stringify(chunk),actorId,sourceId],
      );
      inserted += added.rowCount ?? 0;
    }
    const archived = await db.query(
      "UPDATE medicine_market_cards SET archived=true,revision=revision+1,updated_at=now() WHERE id=815 AND kind='medicine' AND NOT archived RETURNING id",
    );
    const duplicates = repeatedSource + prepared.length - inserted;
    await db.query(
      "UPDATE market_card_import_runs SET status='complete',source_rows=$2,inserted=$3,duplicates=$4,skipped=$5,arabic_names=$6,archived_existing=$7,error_code=NULL,updated_at=now() WHERE id=$1",
      [runId,result.rows.length,inserted,duplicates,skipped,arabicNames,archived.rowCount ?? 0],
    );
    await db.query(
      "INSERT INTO audit_events(actor_id,actor_name,scope,company_id,action,target_type,target_id,before_value,after_value) " +
      "VALUES($1,$2,'public',NULL,'medicine-market.bulk_import_ibn_hayyan','medicine-market',NULL,NULL,$3::jsonb)",
      [actorId,actorName,JSON.stringify({sourceId,runId,sourceRows:result.rows.length,inserted,duplicates,skipped,arabicNames,archivedExisting:archived.rowCount ?? 0})],
    );
    await db.query("COMMIT"); inTransaction = false;
  } catch (error) {
    if (inTransaction) { try { await db.query("ROLLBACK"); } catch { /* connection may be gone */ } }
    try { await pool.query("UPDATE market_card_import_runs SET status='failed',error_code='promotion_failed',updated_at=now() WHERE id=$1 AND status='running'",[runId]); } catch { /* logged below */ }
    console.error("MARKET_STAGING_PROMOTION_FAILED", error && typeof error === "object" && "code" in error ? String(error.code) : "internal");
  } finally { db.release(); }
}


/** One database-side update formats all imported medicine names without per-card requests. */
async function titleCaseImportedMarketNames(pool: Pool, sourceId: number, runId: string, actorId: number, actorName: string) {
  const db = await pool.connect();
  let inTransaction = false;
  try {
    await db.query("BEGIN"); inTransaction = true;
    await db.query("SET LOCAL statement_timeout='120s'");
    await db.query("SELECT pg_advisory_xact_lock(714390219)");
    const totalResult = await db.query<{total: number}>(
      "SELECT count(*)::integer AS total FROM medicine_market_cards WHERE kind='medicine' AND status='published' AND NOT archived AND data->>'importSourceId'=$1",
      [String(sourceId)],
    );
    const total = totalResult.rows[0]?.total ?? 0;
    const changed = await db.query(
      "WITH renamed AS (" +
      " SELECT id,initcap(lower(name)) AS titled_name," +
      " initcap(lower(COALESCE(data->>'englishName',name))) AS titled_english" +
      " FROM medicine_market_cards WHERE kind='medicine' AND status='published' AND NOT archived AND data->>'importSourceId'=$1" +
      ") UPDATE medicine_market_cards c SET name=r.titled_name," +
      " data=jsonb_set(c.data,'{englishName}',to_jsonb(r.titled_english),true)," +
      " revision=c.revision+1,updated_at=now() FROM renamed r WHERE c.id=r.id" +
      " AND (c.name IS DISTINCT FROM r.titled_name OR c.data->>'englishName' IS DISTINCT FROM r.titled_english)",
      [String(sourceId)],
    );
    await db.query(
      "UPDATE market_card_name_format_runs SET status='complete',total=$2,changed=$3,error_code=NULL,updated_at=now() WHERE id=$1",
      [runId,total,changed.rowCount ?? 0],
    );
    await db.query(
      "INSERT INTO audit_events(actor_id,actor_name,scope,company_id,action,target_type,target_id,before_value,after_value)" +
      " VALUES($1,$2,'public',NULL,'medicine-market.bulk_title_case','medicine-market',NULL,NULL,$3::jsonb)",
      [actorId,actorName,JSON.stringify({runId,sourceId,total,changed:changed.rowCount ?? 0})],
    );
    await db.query("COMMIT"); inTransaction = false;
  } catch(error) {
    if(inTransaction) { try { await db.query("ROLLBACK"); } catch { /* disconnected */ } }
    try { await pool.query("UPDATE market_card_name_format_runs SET status='failed',error_code='format_failed',updated_at=now() WHERE id=$1 AND status='running'",[runId]); } catch { /* check server logs */ }
    console.error("MARKET_BULK_TITLE_CASE_FAILED",error && typeof error==="object" && "code" in error ? String(error.code) : "internal");
  } finally { db.release(); }
}


/** The entire Ibn Hayyan name conversion is committed or rolled back together. */
async function arabizeImportedMarketNames(pool:Pool, sourceId:number, runId:string, actorId:number, actorName:string){
  const db=await pool.connect();
  let inTransaction=false;
  try {
    await db.query("BEGIN");inTransaction=true;
    await db.query("SET LOCAL statement_timeout='240s'");
    await db.query("SELECT pg_advisory_xact_lock(714390220)");
    const cards=await db.query<{id:number;name:string;revision:number;data:Record<string,unknown>}>(
      "SELECT id,name,revision,data FROM medicine_market_cards"+
      " WHERE kind='medicine' AND status='published' AND NOT archived AND data->>'importSourceId'=$1"+
      " ORDER BY id FOR UPDATE",
      [String(sourceId)],
    );
    let originalArabic=0,remainingLatin=0,truncated=0,changed=0;
    const updates:Array<{id:number;arabic_name:string;search_key:string}>=[];
    for(const card of cards.rows){
      const raw=typeof card.data?.englishName==="string"?card.data.englishName:card.name;
      if(/[\u0600-\u06FF]/.test(raw))originalArabic++;
      let translated=arabizeMarketName(raw);
      if(!translated)continue;
      if(translated.length>300){translated=translated.slice(0,298).trimEnd()+"…";truncated++;}
      if(/[A-Za-z]/.test(translated))remainingLatin++;
      if(translated!==card.name){
        updates.push({id:card.id,arabic_name:translated,search_key:normalizedArabicSearch(translated)});
      }
    }
    for(let n=0;n<updates.length;n+=800){
      const batch=updates.slice(n,n+800);
      const result=await db.query(
        "WITH entries AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id integer,arabic_name text,search_key text))"+
        " UPDATE medicine_market_cards c SET name=x.arabic_name,"+
        " data=c.data || jsonb_build_object('arabicSearchKey',x.search_key,'arabicNameAutoGenerated',true,"+
        " 'arabicNameEngine','phonetic-lexicon-v1','arabicNameNeedsReview',true),"+
        " revision=c.revision+1,updated_at=now()"+
        " FROM entries x WHERE c.id=x.id AND c.kind='medicine'"+
        " AND c.status='published' AND NOT c.archived"+
        " AND c.data->>'importSourceId'=$2 AND c.name IS DISTINCT FROM x.arabic_name",
        [JSON.stringify(batch),String(sourceId)],
      );
      changed+=result.rowCount??0;
    }
    if(changed!==updates.length)throw new Error("arabization_changed_count_mismatch");
    await db.query(
      "UPDATE market_card_arabization_runs SET status='complete',"+
      " total=$2,changed=$3,original_arabic=$4,remaining_latin=$5,truncated=$6,"+
      " error_code=NULL,updated_at=now() WHERE id=$1",
      [runId,cards.rows.length,changed,originalArabic,remainingLatin,truncated],
    );
    await db.query(
      "INSERT INTO audit_events(actor_id,actor_name,scope,company_id,action,target_type,target_id,before_value,after_value)"+
      " VALUES($1,$2,'public',NULL,'medicine-market.bulk_arabize_ibn_hayyan','medicine-market',NULL,NULL,$3::jsonb)",
      [actorId,actorName,JSON.stringify({runId,sourceId,total:cards.rows.length,changed,originalArabic,remainingLatin,truncated,engine:"phonetic-lexicon-v1"})],
    );
    await db.query("COMMIT");inTransaction=false;
  }catch(err){
    if(inTransaction){try{await db.query("ROLLBACK");}catch{/* disconnected */}}
    try{await pool.query("UPDATE market_card_arabization_runs SET status='failed',error_code='arabization_failed',updated_at=now() WHERE id=$1 AND status='running'",[runId]);}catch{/* check logs */}
    console.error("MARKET_ARABIZATION_FAILED",err instanceof Error?err.message:"internal");
  }finally{db.release();}
}

export function marketStagingRoutes(pool:Pool, access:MarketAccess, isolated:boolean) {
  const router=Router();
  const authorize=async(req:Parameters<MarketAccess["viewer"]>[1])=>{
    const u=await access.viewer(pool,req);if(!u?.owner || u.suspended || u.archived)deny();
    await access.enabled(pool,req);
    if(!isolated)throw new HttpError(503,"market_isolation_required","الاستقبال متاح في قاعدة السوق المنفصلة فقط");
    return u;
  };

  router.get("/medicine-market/staging/medawee-items", handler(async (req, res) => {
    await authorize(req);
    res.json(await listMedaweeItems(pool, parse(medaweeItemListSchema, req.query)));
  }));

  router.post("/medicine-market/staging/medawee-items", handler(async (req, res) => {
    const user = await authorize(req);
    const result = await intakeMedaweeItems(pool, user.id, parse(medaweeItemBatchSchema, req.body));
    res.status(result.replayed ? 200 : 201).json(result);
  }));

  router.patch("/medicine-market/staging/medawee-items", handler(async (req, res) => {
    const user = await authorize(req);
    res.json(await reviewMedaweeItems(pool, user, parse(medaweeItemReviewBatchSchema, req.body)));
  }));

  router.get("/medicine-market/staging/medawee-agents",handler(async(req,res)=>{
    await authorize(req);
    const page=parse(z.coerce.number().int().min(1).max(100000).default(1),req.query.page);
    const pageSize=parse(z.coerce.number().int().min(1).max(100).default(50),req.query.pageSize);
    const result=await pool.query(
      `${selectMedaweeAgents("medawee_agent_manufacturers_staging")}
        ORDER BY staging.agent_url, staging.manufacturer_name
        LIMIT $1 OFFSET $2`,
      [pageSize+1,(page-1)*pageSize],
    );
    res.json({items:result.rows.slice(0,pageSize),page,pageSize,hasMore:result.rows.length>pageSize});
  }));

  router.post("/medicine-market/staging/medawee-agents",handler(async(req,res)=>{
    await authorize(req);
    const {entries}=parse(medaweeAgentBatchSchema,req.body);
    const result=await pool.query(
      `INSERT INTO medawee_agent_manufacturers_staging(agent_name, manufacturer_name, agent_url)
       SELECT entry."agentName", entry."manufacturerName", entry."agentUrl"
         FROM jsonb_to_recordset($1::jsonb) AS entry("agentName" text, "manufacturerName" text, "agentUrl" text)
        ORDER BY entry."agentUrl", entry."manufacturerName", entry."agentName"
       ON CONFLICT (agent_url, manufacturer_name) DO NOTHING`,
      [JSON.stringify(entries)],
    );
    res.json({submitted:entries.length,inserted:result.rowCount,alreadyPresent:entries.length-(result.rowCount??0)});
  }));

  router.patch("/medicine-market/staging/medawee-agents", handler(async(req,res)=>{
    await authorize(req);
    const {entries}=parse(medaweeManufacturerVerificationSchema,req.body);
    const keys=entries.map(e=>JSON.stringify([e.agentUrl,e.manufacturerName]));
    if(new Set(keys).size!==keys.length)
      throw new HttpError(400,"duplicate_entry","تكرر سجل واحد في طلب التعديل");
    const sorted=entries.slice().sort((a,b)=>
      a.agentUrl.localeCompare(b.agentUrl) || a.manufacturerName.localeCompare(b.manufacturerName));
    const items=await transaction(pool,async db=>{
      const updated=[];
      for(const e of sorted){
        if(e.agentLink){
          if(!e.manufacturerVerified)
            throw new HttpError(400,"medawee_manufacturer_not_verified","يجب تأكيد وجود كرت المصنع قبل تسجيل الربط");
          const link=await db.query(
            `SELECT 1 ${medaweeMarketLink}
               AND manufacturer.id=$1 AND agent.id=$2
              FOR SHARE OF manufacturer, agent`,
            [e.agentLink.manufacturerCardId,e.agentLink.agentCardId],
          );
          if(!link.rowCount)
            throw new HttpError(409,"medawee_agent_link_missing","لا يوجد رابط فعّال بين كرت المصنع وكرت الوكيل المحددين");
        }
        const result=await db.query(
          `WITH updated AS (
            UPDATE medawee_agent_manufacturers_staging
               SET manufacturer_verified=$3, revision=revision+1,
                   linked_manufacturer_card_id=CASE WHEN NOT $3::boolean OR $5::boolean THEN $6 ELSE linked_manufacturer_card_id END,
                   linked_agent_card_id=CASE WHEN NOT $3::boolean OR $5::boolean THEN $7 ELSE linked_agent_card_id END
             WHERE agent_url=$1 AND manufacturer_name=$2 AND revision=$4
             RETURNING *
          )
          ${selectMedaweeAgents("updated")}`,
          [e.agentUrl,e.manufacturerName,e.manufacturerVerified,e.expectedRevision,
           e.agentLink!==undefined,e.agentLink?.manufacturerCardId??null,e.agentLink?.agentCardId??null],
        );
        if(!result.rows[0])
          throw new HttpError(409,"conflict","السجل غير موجود أو تغيّر؛ أعد قراءته قبل التعديل");
        updated.push(result.rows[0]);
      }
      return updated;
    });
    res.json({items,updated:items.length});
  }));

  router.post("/medicine-market/saba-2024/import",handler(async(req,res)=>{
    const user=await authorize(req);
    const input=parse(sabaImportSchema,req.body);
    const {rows,fingerprint}=unpackSabaRows(input);
    // Imported prices are historical (18 Aug 2024), not live/current prices.
    const old=await pool.query("SELECT id,source_sha256,data_sha256,status,total,inserted,matched,changed,skipped FROM market_saba_catalog_runs WHERE source_sha256=$1 OR id=$2 ORDER BY created_at DESC LIMIT 2",[input.sourceSha256,input.idempotencyKey]);
    const previous=old.rows[0];
    if(previous){
      if(previous.source_sha256!==input.sourceSha256 || previous.data_sha256!==fingerprint)
        throw new HttpError(409,"saba_duplicate","ملف سبأ أو مفتاح العملية مرتبط ببيانات مختلفة");
      res.status(previous.status==="running"?202:200).json(previous);return;
    }
    const result=await pool.query(
      "INSERT INTO market_saba_catalog_runs(id,actor_id,source_sha256,data_sha256,status,total) VALUES($1,$2,$3,$4,'running',$5) RETURNING id,status,total",
      [input.idempotencyKey,user.id,input.sourceSha256,fingerprint,rows.length],
    );
    void importSabaCatalog(pool,input,user.id,user.displayName);
    res.status(202).json(result.rows[0]);
  }));
  router.get("/medicine-market/saba-2024/status",handler(async(req,res)=>{
    await authorize(req);
    const runs=await pool.query("SELECT * FROM market_saba_catalog_runs ORDER BY created_at DESC LIMIT 5");
    res.json({runs:runs.rows});
  }));

  router.post("/medicine-market/staging/:sourceId/append",handler(async(req,res)=>{
    const owner=await authorize(req);
    await access.viewer(pool,req,true);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const input=parse(stagingAppendSchema,req.body);
    res.json(await transaction(pool,db=>appendStagingRows(db,sourceId,input,owner)));
  }));
  router.get("/medicine-market/staging/:sourceId/image-labels",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    res.json(await listMarketImageLabels(pool,sourceId));
  }));
  router.patch("/medicine-market/staging/:sourceId/image-labels",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    res.json(await saveMarketImageLabels(pool,sourceId,parse(marketImageLabelBatchSchema,req.body)));
  }));
  router.post("/medicine-market/staging/preview-images",handler(async(req,res)=>{
    const user=await authorize(req);
    res.json(await stageImageAssets(pool,user.id,parse(stagingImageAssetsSchema,req.body)));
  }));
  router.get("/medicine-market/staging/:sourceId/rows/:position/preview-image",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const position=parse(z.coerce.number().int().positive(),req.params.position);
    const bytes=await getStagedImageAsset(pool,sourceId,position);if(!bytes)missing();
    res.set("Cache-Control","no-store").set("Content-Security-Policy","default-src 'none'; sandbox")
      .type("image/webp").send(bytes);
  }));
  router.post("/medicine-market/staging/image-filenames/match-easy",handler(async(req,res)=>{
    await authorize(req);
    res.json(await matchImageNamesEasy(pool,parse(imageNameMatchSchema,req.body)));
  }));
  router.post("/medicine-market/staging/image-filenames",handler(async(req,res)=>{
    const user=await authorize(req);
    const input=parse(imageFilenameBatchSchema,req.body);
    const [file,arabic,marketName,card,status,archive]=imageFilenameColumns;
    const rows=input.entries.map(entry=>({
      [file]:entry.filename,[arabic]:entry.sourceArabicName??null,[marketName]:null,
      [card]:null,[status]:null,[archive]:input.archiveName,
    }));
    const raw=Buffer.from(JSON.stringify(rows));
    const fingerprint=createHash("sha256").update(raw).digest("hex");
    const key="image-filenames:"+input.archiveDriveId;
    const result=await transaction(pool,async db=>{
      await db.query("SELECT pg_advisory_xact_lock(714390226)");
      const existing=(await db.query(
        "SELECT id,sha256,row_count FROM market_import_sources WHERE source_key=$1 LIMIT 1",[key],
      )).rows[0];
      if(existing){
        if(existing.sha256!==fingerprint)throw new HttpError(409,"image_filename_source_changed","أسماء هذا الملف سُجلت سابقًا بمحتوى مختلف");
        return {sourceId:String(existing.id),rows:Number(existing.row_count),replayed:true};
      }
      const jobId=randomUUID();
      const bundleHash=createHash("sha256").update(key+":"+fingerprint).digest("hex");
      await db.query("INSERT INTO market_import_jobs(id,bundle_sha256,actor_id,status) VALUES($1,$2,$3,'complete')",[jobId,bundleHash,user.id]);
      async function* lines(){
        yield JSON.stringify({type:"source",key,filename:input.archiveName,driveId:input.archiveDriveId,
          modifiedAt:input.modifiedAt??"",sha256:fingerprint,byteSize:raw.length,rowCount:rows.length,
          metadata:{format:"image-filename-index",columns:imageFilenameColumns,attachment:"filename index only"}});
        for(let p=0;p<raw.length;p+=196608)
          yield JSON.stringify({type:"chunk",index:p/196608,data:raw.subarray(p,p+196608).toString("base64")});
        for(const [i,row] of rows.entries())
          yield JSON.stringify({type:"row",section:imageFilenameSection,position:i+1,payload:JSON.stringify(row)});
        yield '{"type":"end"}';
      }
      await loadStagingLines(db,jobId,lines());
      const source=(await db.query("SELECT id FROM market_import_sources WHERE job_id=$1 AND source_key=$2",[jobId,key])).rows[0];
      return {sourceId:String(source.id),rows:rows.length,replayed:false};
    });
    res.status(result.replayed?200:201).json(result);
  }));
  router.post("/medicine-market/staging/import",handler(async(req,res)=>{
    const user=await authorize(req),input=parse(stagingImportSchema,req.body);
    const db=await pool.connect();let handed=false,locked=false;
    try {
      locked=(await db.query("SELECT pg_try_advisory_lock(714390215) AS ok")).rows[0].ok;
      if(!locked)throw new HttpError(409,"staging_busy","يوجد استيراد قيد التنفيذ");
      const old=(await db.query("SELECT id,bundle_sha256,status FROM market_import_jobs WHERE id=$1 OR bundle_sha256=$2",[input.idempotencyKey,input.sha256])).rows;
      if(old.length && (old.length!==1 || old[0].id!==input.idempotencyKey || old[0].bundle_sha256!==input.sha256))throw new HttpError(409,"staging_duplicate","حزمة أو مفتاح استيراد مكرر");
      if(old[0]?.status==="complete"){res.json({id:input.idempotencyKey,status:"complete"});return;}
      await db.query("INSERT INTO market_import_jobs(id,bundle_sha256,actor_id,status) VALUES($1,$2,$3,'running') ON CONFLICT(id) DO UPDATE SET status='running',error_code=NULL,updated_at=now()",[input.idempotencyKey,input.sha256,user.id]);
      handed=true;
      void receiveBundle(db,input).catch(()=>console.error("MARKET_STAGING_IMPORT_FAILED")).finally(async()=>{try{await db.query("SELECT pg_advisory_unlock(714390215)");}finally{db.release();}});
      res.status(202).json({id:input.idempotencyKey,status:"running"});
    } finally {if(!handed){try{if(locked)await db.query("SELECT pg_advisory_unlock(714390215)");}finally{db.release();}}}
  }));
  router.get("/medicine-market/staging",handler(async(req,res)=>{
    await authorize(req);
    const jobs=await pool.query("SELECT id,bundle_sha256,status,error_code,created_at,updated_at FROM market_import_jobs ORDER BY created_at DESC LIMIT 100");
    const sources=await pool.query(`
      SELECT s.*,
        (SELECT count(*)::int FROM market_import_rows r WHERE r.source_id=s.id) AS actual_rows,
        (SELECT coalesce(sum(octet_length(c.data)),0)::text FROM market_import_chunks c WHERE c.source_id=s.id) AS actual_bytes,
        CASE WHEN s.metadata->>'targetTable' = 'market_agent_catalog_staging' THEN (
          SELECT coalesce(jsonb_agg(jsonb_build_object(
            'section', grouped.section, 'row_count', grouped.row_count
          ) ORDER BY grouped.section), '[]'::jsonb)
          FROM (
            SELECT r.section, count(*)::int AS row_count
            FROM market_import_rows r
            WHERE r.source_id=s.id
            GROUP BY r.section
          ) AS grouped
        ) ELSE '[]'::jsonb END AS sections
      FROM market_import_sources s
      ORDER BY s.id LIMIT 1000
    `);
    res.json({jobs:jobs.rows,sources:sources.rows,stagingVersion:"20261107-title-case"});
  }));
  router.post("/medicine-market/staging/:sourceId/promote-medicines",handler(async(req,res)=>{
    const u=await access.viewer(pool,req,true);
    if(!u?.owner || u.suspended || u.archived)deny();
    await access.enabled(pool,req);
    if(!isolated)throw new HttpError(503,"market_isolation_required","الترحيل متاح في قاعدة السوق المنفصلة فقط");
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const input=parse(bulkMedicinePromotionSchema,req.body);
    const source=await pool.query(
      "SELECT s.id,s.filename,s.row_count,j.status FROM market_import_sources s JOIN market_import_jobs j ON j.id=s.job_id WHERE s.id=$1",
      [sourceId],
    );
    if(!source.rowCount || source.rows[0].status!=="complete" || !String(source.rows[0].filename).includes("ابن حيان"))
      throw new HttpError(400,"invalid_source","يجب اختيار مصدر ابن حيان المكتمل في جدول السوق المؤقت");
    const prior=await pool.query("SELECT * FROM market_card_import_runs WHERE source_id=$1",[sourceId]);
    if(prior.rowCount){res.status(prior.rows[0].status==="running"?202:200).json(prior.rows[0]);return;}
    await pool.query(
      "INSERT INTO market_card_import_runs(id,source_id,actor_id,status) VALUES($1,$2,$3,'running')",
      [input.idempotencyKey,sourceId,u.id],
    );
    void promoteStagedMedicines(pool,sourceId,input.idempotencyKey,u.id,u.displayName);
    res.status(202).json({id:input.idempotencyKey,sourceId,status:"running"});
  }));
  router.get("/medicine-market/staging/:sourceId/promote-status",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const run=await pool.query("SELECT * FROM market_card_import_runs WHERE source_id=$1",[sourceId]);
    if(!run.rowCount)missing();
    res.json(run.rows[0]);
  }));

  router.post("/medicine-market/staging/:sourceId/title-case",handler(async(req,res)=>{
    const u=await access.viewer(pool,req,true);
    if(!u?.owner || u.suspended || u.archived)deny();
    await access.enabled(pool,req);
    if(!isolated)throw new HttpError(503,"market_isolation_required","التعديل الجماعي متاح في قاعدة السوق المنفصلة فقط");
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const input=parse(bulkMedicinePromotionSchema,req.body);
    const source=await pool.query(
      "SELECT s.filename,j.status FROM market_import_sources s JOIN market_import_jobs j ON j.id=s.job_id WHERE s.id=$1",
      [sourceId],
    );
    if(!source.rowCount || source.rows[0].status!=="complete" || !String(source.rows[0].filename).includes("ابن حيان"))
      throw new HttpError(400,"invalid_source","المصدر يجب أن يكون جدول ابن حيان المكتمل");
    const result=await pool.query(
      "INSERT INTO market_card_name_format_runs(id,source_id,operation,actor_id,status)" +
      " VALUES($1,$2,'title_case',$3,'running') ON CONFLICT(source_id,operation) DO NOTHING RETURNING id",
      [input.idempotencyKey,sourceId,u.id],
    );
    if(result.rowCount) {
      void titleCaseImportedMarketNames(pool,sourceId,input.idempotencyKey,u.id,u.displayName);
      res.status(202).json({id:input.idempotencyKey,sourceId,status:"running"});
    } else {
      const prior=await pool.query("SELECT * FROM market_card_name_format_runs WHERE source_id=$1 AND operation='title_case'",[sourceId]);
      res.status(prior.rows[0]?.status==="running"?202:200).json(prior.rows[0]);
    }
  }));
  router.get("/medicine-market/staging/:sourceId/title-case-status",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const run=await pool.query("SELECT * FROM market_card_name_format_runs WHERE source_id=$1 AND operation='title_case'",[sourceId]);
    if(!run.rowCount)missing();
    res.json(run.rows[0]);
  }));

  router.get("/medicine-market/staging/:sourceId/arabize-preview",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const rows=await pool.query<{id:number;name:string;data:Record<string,unknown>}>(
      "WITH numbered AS (SELECT id,name,data,row_number() OVER (ORDER BY id DESC) AS rn"+
      " FROM medicine_market_cards WHERE kind='medicine' AND status='published' AND NOT archived"+
      " AND data->>'importSourceId'=$1)"+
      " SELECT id,name,data FROM numbered WHERE rn IN (1,3,10,20,50,800,2200,4100,5700,9000,12000,17000,22500,28500) ORDER BY rn",
      [String(sourceId)],
    );
    res.json({engine:"phonetic-lexicon-v1",items:rows.rows.map(x=>({
      id:x.id,original:x.data.englishName??x.name,arabic:arabizeMarketName(String(x.data.englishName??x.name)),
    }))});
  }));
  router.post("/medicine-market/staging/:sourceId/arabize",handler(async(req,res)=>{
    const user=await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const input=parse(bulkMedicinePromotionSchema,req.body);
    const source=await pool.query(
      "SELECT s.filename,j.status FROM market_import_sources s JOIN market_import_jobs j ON j.id=s.job_id WHERE s.id=$1",
      [sourceId],
    );
    if(!source.rowCount||source.rows[0].status!=="complete"||
       !String(source.rows[0].filename).includes("ابن حيان"))
      throw new HttpError(400,"invalid_source","المصدر يجب أن يكون جدول ابن حيان المكتمل");
    const inserted=await pool.query(
      "INSERT INTO market_card_arabization_runs(id,source_id,actor_id,status)"+
      " VALUES($1,$2,$3,'running') ON CONFLICT(source_id) DO NOTHING RETURNING id",
      [input.idempotencyKey,sourceId,user.id],
    );
    if(!inserted.rowCount){
      const previous=await pool.query("SELECT * FROM market_card_arabization_runs WHERE source_id=$1",[sourceId]);
      res.status(previous.rows[0].status==="running"?202:200).json(previous.rows[0]);return;
    }
    void arabizeImportedMarketNames(pool,sourceId,input.idempotencyKey,user.id,user.displayName);
    res.status(202).json({id:input.idempotencyKey,sourceId,status:"running"});
  }));
  router.get("/medicine-market/staging/:sourceId/arabize-status",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const prior=await pool.query("SELECT * FROM market_card_arabization_runs WHERE source_id=$1",[sourceId]);
    if(!prior.rowCount)missing();
    res.json(prior.rows[0]);
  }));
  router.post("/medicine-market/staging/:sourceId/apply-sale-prices",handler(async(req,res)=>{
    const owner=await authorize(req);
    await access.viewer(pool,req,true);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const input=parse(stagingPricesSchema,req.body);
    res.json(await transaction(pool,db=>applyStagingSalePrices(db,sourceId,input.entries,owner)));
  }));
  // Progress metadata is deliberately separate from immutable source rows.
  // No followup row means "unprocessed"; complete rows can be excluded from future scans.
  router.get("/medicine-market/staging/:sourceId/rows",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const q=parse(z.object({
      after:z.coerce.number().int().min(0).default(0),
      section:z.string().max(500),
      pageSize:z.coerce.number().int().min(1).max(20).default(10),
      workStatus:z.enum(["all","unprocessed","partial","complete"]).default("all"),
    }).strict(),req.query);
    if(!(await pool.query("SELECT 1 FROM market_import_sources WHERE id=$1",[sourceId])).rowCount)missing();
    const rows=await pool.query(
      "SELECT r.section,r.position,CASE WHEN r.section='أسماء الصور' THEN r.payload::text ELSE r.payload_text END AS payload_text,r.market_card_id AS \"marketCardId\"," +
      " COALESCE(f.status,'unprocessed') AS followup_status," +
      " COALESCE(f.completed_fields,ARRAY[]::text[]) AS completed_fields," +
      " COALESCE(f.remaining_fields,ARRAY[]::text[]) AS remaining_fields," +
      " COALESCE(f.card_refs,'[]'::jsonb) AS card_refs," +
      " COALESCE(f.notes,'') AS followup_notes," +
      " COALESCE(f.revision,0) AS followup_revision,f.updated_at AS followup_updated_at" +
      " FROM market_import_rows r LEFT JOIN market_import_row_followups f" +
      " ON f.source_id=r.source_id AND f.section=r.section AND f.position=r.position" +
      " WHERE r.source_id=$1 AND r.section=$2 AND r.position>$3" +
      " AND ($5='all' OR COALESCE(f.status,'unprocessed')=$5)" +
      " ORDER BY r.position LIMIT $4",
      [sourceId,q.section,q.after,q.pageSize,q.workStatus],
    );
    res.json({items:rows.rows});
  }));
  router.get("/medicine-market/staging/:sourceId/followup-summary",handler(async(req,res)=>{
    await authorize(req);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const q=parse(z.object({section:z.string().min(1).max(500)}).strict(),req.query);
    if(!(await pool.query("SELECT 1 FROM market_import_sources WHERE id=$1",[sourceId])).rowCount)missing();
    const result=await pool.query(
      "SELECT count(*)::int AS total," +
      " count(*) FILTER (WHERE f.status IS NULL)::int AS unprocessed," +
      " count(*) FILTER (WHERE f.status='partial')::int AS partial," +
      " count(*) FILTER (WHERE f.status='complete')::int AS complete" +
      " FROM market_import_rows r LEFT JOIN market_import_row_followups f" +
      " ON f.source_id=r.source_id AND f.section=r.section AND f.position=r.position" +
      " WHERE r.source_id=$1 AND r.section=$2",
      [sourceId,q.section],
    );
    res.json({sourceId,section:q.section,...result.rows[0]});
  }));
  router.post("/medicine-market/staging/:sourceId/followups",handler(async(req,res)=>{
    const user=await authorize(req);
    // Market DB must have the owner snapshot before history rows reference it.
    await access.viewer(pool,req,true);
    const sourceId=parse(z.coerce.number().int().positive(),req.params.sourceId);
    const input=parse(followupBatchSchema,req.body);
    const seen=new Set<string>();
    for(const e of input.entries){
      const key=e.section+"\u0000"+e.position;
      if(seen.has(key))throw new HttpError(400,"duplicate_followup_row","تكرر السجل في نفس الدفعة");
      seen.add(key);
    }
    const items=await transaction(pool,async db=>{
      const results:{section:string;position:number;status:string;revision:number}[]=[];
      for(const e of input.entries){
        const exists=await db.query(
          "SELECT 1 FROM market_import_rows WHERE source_id=$1 AND section=$2 AND position=$3",
          [sourceId,e.section,e.position]);
        if(!exists.rowCount)throw new HttpError(404,"staging_row_not_found",
          "سجل المصدر المحدد غير موجود");
        const current=await db.query(
          "SELECT status,completed_fields,remaining_fields,card_refs,notes,revision" +
          " FROM market_import_row_followups WHERE source_id=$1 AND section=$2 AND position=$3 FOR UPDATE",
          [sourceId,e.section,e.position]);
        const old=current.rows[0]??null;
        if((old?.revision??0)!==e.expectedRevision)
          throw new HttpError(409,"followup_revision","تغيرت حالة متابعة السجل؛ أعد القراءة");
        const refs=new Set(e.cardRefs.map(x=>x.id));
        if(refs.size!==e.cardRefs.length)
          throw new HttpError(400,"duplicate_card_ref","كرر مرجع كرت في السجل نفسه");
        for(const ref of e.cardRefs){
          const check=await db.query(
            "SELECT 1 FROM medicine_market_cards WHERE id=$1 AND kind=$2",
            [ref.id,ref.kind]);
          if(!check.rowCount)
            throw new HttpError(400,"missing_card_ref","لا يمكن ربط سجل المصدر بكرت غير موجود");
        }
        const revision=e.expectedRevision+1;
        await db.query(
          "INSERT INTO market_import_row_followups" +
          "(source_id,section,position,status,completed_fields,remaining_fields,card_refs,notes,revision,updated_by)" +
          " VALUES($1,$2,$3,$4,$5::text[],$6::text[],$7::jsonb,$8,$9,$10)" +
          " ON CONFLICT (source_id,section,position) DO UPDATE SET" +
          " status=EXCLUDED.status,completed_fields=EXCLUDED.completed_fields," +
          " remaining_fields=EXCLUDED.remaining_fields,card_refs=EXCLUDED.card_refs," +
          " notes=EXCLUDED.notes,revision=EXCLUDED.revision," +
          " updated_by=EXCLUDED.updated_by,updated_at=now()",
          [sourceId,e.section,e.position,e.status,e.completedFields,e.remainingFields,
            JSON.stringify(e.cardRefs),e.notes,revision,user.id],
        );
        await db.query(
          "INSERT INTO market_import_row_followup_history" +
          "(source_id,section,position,revision,old_value,new_value,actor_id)" +
          " VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)",
          [sourceId,e.section,e.position,revision,
            old?JSON.stringify(old):null,
            JSON.stringify({status:e.status,completedFields:e.completedFields,
              remainingFields:e.remainingFields,cardRefs:e.cardRefs,notes:e.notes}),
            user.id],
        );
        results.push({section:e.section,position:e.position,status:e.status,revision});
      }
      return results;
    });
    res.json({sourceId,items});
  }));
  return router;
}
