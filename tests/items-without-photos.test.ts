import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import sharp from "sharp";
import { missingItemPhotoGroupWhere } from "../apps/api/src/routes-items-without-photos.ts";
import { canUseMissingItemPhotos, missingItemPhotoShelves } from "../packages/contracts/src/missing-item-photo-shelves.ts";
import { buildMarketImageVariants } from "../apps/api/src/market/image-variants.ts";

test("Dar Al-Dawa photo task is allowed only for owner and active sales",()=>{
  const staff={owner:false,suspended:false,archived:false};
  assert(canUseMissingItemPhotos(2,staff,["sales"]));
  assert(canUseMissingItemPhotos(2,{...staff,owner:true},[]));
  assert(!canUseMissingItemPhotos(3,{...staff,owner:true},["sales"]));
  assert(!canUseMissingItemPhotos(2,{...staff,suspended:true},["sales"]));
  assert(!canUseMissingItemPhotos(2,{...staff,archived:true},["sales"]));
  assert(!canUseMissingItemPhotos(2,staff,["cashier","purchases"]));
});

test("shelf groups are non-overlapping, use linked shelf first and exclude returns, nonpositive stock and existing photos",async t=>{
  const db=new PGlite();t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE items(id int,company_id int,active bool,image_id text,shelf text,shelf_id int);
    CREATE TABLE item_shelves(id int,company_id int,name text);
    CREATE TABLE item_statistics(item_id int,company_id int,stock_showroom numeric,stock_warehouse numeric,stock_returns numeric);
    INSERT INTO item_shelves VALUES(1,2,' ر-١ '),(1,3,'غ');
    INSERT INTO items VALUES
      (1,2,true,null,'أ1',null),(2,2,true,null,'غ-قديم',1),(3,2,true,null,'ذ 1',null),
      (4,2,true,null,'ز',null),(5,2,true,null,'ع',null),(6,2,true,null,'غ',null),
      (7,2,true,null,'ي',null),(8,2,true,null,'  ',null),(9,2,true,'photo','ر',null),
      (10,2,true,null,'ر',null),(11,2,false,null,'ر',null),(12,3,true,null,'ر',null),
      (13,2,true,null,'ر',null),(14,2,true,null,'ر',null);
    INSERT INTO item_statistics
      SELECT id,company_id,case id when 10 then 0 when 13 then -5 when 14 then 0 else 1 end,
        case id when 14 then 1 else 0 end,10 FROM items;
  `);
  const ids=async (key:keyof typeof missingItemPhotoShelves)=>(await db.query<{id:number}>(
    `SELECT i.id ${missingItemPhotoGroupWhere} ORDER BY i.id`,
    [2,missingItemPhotoShelves[key].letters,key==="last"])).rows.map(e=>e.id);
  assert.deepEqual(await ids("first"),[1,2,3,14]);
  assert.deepEqual(await ids("middle"),[4,5]);
  assert.deepEqual(await ids("last"),[6,7,8]);
});

test("quick capture preserves the entire image and produces a lightweight thumbnail",async()=>{
  const original=await sharp({create:{width:420,height:300,channels:3,background:"white"}})
    .composite([{input:await sharp({create:{width:60,height:74,channels:3,background:"black"}}).png().toBuffer(),left:180,top:110}]).png().toBuffer();
  const v=await buildMarketImageVariants(original,{medicine:true,cropWhitespace:false});
  assert.equal(v.previewWidth,420);
  assert.equal(v.previewHeight,300);
  assert(v.preview.length<=50_000);
  assert(v.iconWidth<v.previewWidth&&v.iconHeight<v.previewHeight);
});
