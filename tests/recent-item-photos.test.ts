import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { canSeeRecentItemPhotos } from "../packages/contracts/src/recent-item-photos.ts";
import { recentItemPhotosSql } from "../apps/api/src/routes-recent-item-photos.ts";

test("the photo history is limited to the active owner in Dar Al-Dawa",()=>{
  const owner={owner:true,archived:false,suspended:false};
  assert(canSeeRecentItemPhotos(2,owner));
  assert(!canSeeRecentItemPhotos(2,{...owner,owner:false}));
  assert(!canSeeRecentItemPhotos(2,{...owner,archived:true}));
  assert(!canSeeRecentItemPhotos(2,{...owner,suspended:true}));
  assert(!canSeeRecentItemPhotos(3,owner));
});

test("latest attached photos sort by asset date, show the uploader, and exclude unrelated media",async t=>{
  const db=new PGlite();t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE users(id int PRIMARY KEY,name text,display_name text);
    CREATE TABLE items(id int,company_id int,name text,english_name text,active bool,image_id text,updated_at timestamptz default now());
    CREATE TABLE media_assets(id text PRIMARY KEY,company_id int,purpose text,created_at timestamptz,uploaded_by int);
    INSERT INTO users VALUES(1,'أحمد','مصور'),(2,'الثاني','');
    INSERT INTO media_assets VALUES
      ('newest',2,'item','2026-12-04T22:30:00Z',1),('before',2,'item','2026-12-04T22:00:00Z',2),
      ('wrong',2,'chat','2026-12-05T02:00:00Z',1),('other',3,'item','2026-12-05T02:00:00Z',1),
      ('old-unattached',2,'item','2026-12-05T03:00:00Z',1),('missing-actor',2,'item','2026-12-04T21:30:00Z',NULL);
    INSERT INTO items VALUES
      (1,2,'صنف أول','Novel',true,'newest','2026-12-04T00:00:00Z'),
      (2,2,'صنف ثاني','Other tablet',true,'before','2026-12-05T03:00:00Z'),
      (3,2,'خطأ','Chat',true,'wrong','2026-12-05T03:00:00Z'),
      (4,3,'شركة ثانية','Wrong company',true,'other','2026-12-05T03:00:00Z'),
      (5,2,'شركة ثانية','Cross-company photo',true,'other','2026-12-05T03:00:00Z'),
      (6,2,'قديم','Archived',false,'missing-actor','2026-12-05T03:00:00Z');`);
  const fetch=(q:string,limit=24,offset=0)=>db.query<{itemId:number;savedAt:string;savedBy:string|null;archived:boolean}>(recentItemPhotosSql,[2,q,limit,offset]).then(x=>x.rows);
  const rows=await fetch("");
  assert.deepEqual(rows.map(x=>[x.itemId,x.savedBy,x.archived]),[[1,"مصور",false],[2,"الثاني",false],[6,null,true]]);
  assert.equal(new Date(rows[0].savedAt).toISOString(),"2026-12-04T22:30:00.000Z");
  assert.deepEqual((await fetch("tablet")).map(x=>x.itemId),[2]);
  assert.deepEqual((await fetch("مصور")).map(x=>x.itemId),[1]);
  assert.deepEqual((await fetch("",1,1)).map(x=>x.itemId),[2]);
});
