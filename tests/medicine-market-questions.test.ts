import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import express, { type ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import type { User } from "../packages/contracts/src/index.ts";
import { medicineMarketRoutes } from "../apps/api/src/routes-medicine-market.ts";
import { HttpError } from "../apps/api/src/errors.ts";
import { searchSavedMarketCards } from "../apps/web/src/market-offline.ts";
import { ZodError } from "zod";

test("market questions: all three links, permissions, private solutions, cooldown, repeat history and inline pagination", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  for (const path of ["001_market.sql", "002_reference_geography.sql", "20261116_card_statistics.sql", "20261117_card_rating_statistics.sql", "20261120_drug_classification.sql", "20261127_agent_manufacturer_statistics.sql", "20261130_market_questions.sql", "20261130_z_market_question_options.sql", "20261201_card_extended_relation_statistics.sql", "20261201_market_question_cooldown.sql", "20261201_scientific_name_insert_statistics.sql"])
    await db.exec(await readFile("apps/api/market-migrations/" + path, "utf8"));
  await db.exec("INSERT INTO users(id,display_name) VALUES (1,'Owner'),(2,'Member'),(3,'Third'),(4,'Fourth')");
  const query = db.query.bind(db);
  const pool = { query, connect: async () => ({query, release() {}}) } as unknown as Pool;
  const app = express();
  app.use(express.json());
  app.use(medicineMarketRoutes(pool, {
    async viewer(_db, req, write) {
      const id = Number(req.get("x-test-user") ?? 0);
      if (!id && write) throw new HttpError(401, "unauthenticated", "Sign in");
      return id ? { id, displayName: id===1 ? "Owner":"Member", owner:id===1, kind:id===1 ? "admin":"member" } as User : null;
    },
    async enabled() {},
  }, true));
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error instanceof HttpError ? error.status : error instanceof ZodError ? 400 : 500)
      .json({message:error.message,code:error instanceof HttpError ? error.code : undefined});
  };
  app.use(errors);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {server.close();});
  await once(server,"listening");
  const address=server.address();
  assert.ok(address && typeof address === "object");
  const call=async (method:string,path:string,body?:unknown,user=1,status=200)=>{
    const res=await fetch("http://127.0.0.1:"+address.port+"/medicine-market"+path,{
      method,headers:{"content-type":"application/json","x-test-user":String(user)},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    const val=await res.json();
    assert.equal(res.status,status,JSON.stringify(val));
    return val;
  };
  const create=async (kind:string,name:string)=>
    (await call("POST","/cards",{kind,name,idempotencyKey:randomUUID()},1,201)).card;
  const set=async (id:number,fieldKey:string,value:unknown,expectedValue:unknown=null,status=201)=>
    call("POST","/cards/"+id+"/contributions",{fieldKey,value,expectedValue,idempotencyKey:randomUUID()},1,status);
  const classification=await create("drug-classification","Antibacterials");
  const scientific=await create("scientific-name","Example ingredient");
  const composition=await create("composition","Example composition");
  const other=await create("medicine","Example medicine");
  const payload={name:"Example question?",options:["A","B","C","D"],correctAnswer:2,explanation:"Example explanation",source:"Example source",targetId:composition.id,idempotencyKey:randomUUID()};
  await call("POST","/questions",payload,2,403);
  const question=(await call("POST","/questions",payload,1,201)).card;
  assert.equal((await call("POST","/questions",payload,1,201)).card.id,question.id);
  await call("POST","/questions",{...payload,correctAnswer:3},1,409);
  await call("POST","/cards",{kind:"question",name:"Incomplete",idempotencyKey:randomUUID()},1,400);
  for(const target of [scientific,classification]){
    await call("PUT","/cards/"+target.id+"/questions",{questionId:question.id,linked:true},1);
    await call("PUT","/cards/"+target.id+"/questions",{questionId:question.id,linked:true},1);
  }
  await call("PUT","/cards/"+other.id+"/questions",{questionId:question.id,linked:true},1,400);
  await call("PUT","/cards/"+composition.id+"/questions",{questionId:question.id,linked:false},2,403);
  for(const target of [composition,scientific,classification]){
    const panel=await call("GET","/cards/"+target.id+"/questions",undefined,0);
    assert.deepEqual(panel.items.map((x:{id:number})=>x.id),[question.id]);
  }
  // A query on the catalog, not a client-side sort of the current page.
  const emptyClassification=await create("drug-classification","Newer empty classification");
  const unlinkedComposition=await create("composition","Newer empty composition");
  const unlinkedIngredient=await create("scientific-name","Newer empty ingredient");
  await set(composition.id,"drugClassificationId",classification.id);
  await set(other.id,"compositionId",composition.id);
  const emptyMedicine=await create("medicine","Newer medicine without prescriptions");
  await db.query(`INSERT INTO medicine_market_cards
    (kind,name,normalized_name,status,created_by,idempotency_key,data)
    VALUES ('prescription','Fixture prescription','fixture prescription','published',1,$1,$2::jsonb)`,
    [randomUUID(),JSON.stringify({prescriptionLines:[other.id, {kind:"medicine",id:other.id}, {kind:"composition",id:composition.id}]})]);
  for (const [kind,sort,expected,empty] of [
    ["drug-classification","compositions",classification.id,emptyClassification.id],
    ["drug-classification","medicines",classification.id,emptyClassification.id],
    ["drug-classification","questions",classification.id,emptyClassification.id],
    ["composition","questions",composition.id,unlinkedComposition.id],
    ["scientific-name","questions",scientific.id,unlinkedIngredient.id],
    ["medicine","prescriptions",other.id,emptyMedicine.id],
  ] as const) {
    const path="/cards?kind="+kind+"&sort="+sort;
    const first=await call("GET",path+"&pageSize=1",undefined,0);
    const second=await call("GET",path+"&pageSize=1&page=2",undefined,0);
    assert.equal(first.total,2);
    assert.equal(first.items[0].id,expected);
    assert.equal(first.items[0].statistics.relations[sort],1);
    assert.equal(second.items[0].id,empty);
    assert.equal(second.items[0].statistics.relations[sort],0);
    assert.deepEqual(await call("GET",path+"&navigation=true&pageSize=1&page=2",undefined,0), {ids:[expected,empty]});
    const offline=searchSavedMarketCards([second.items[0],first.items[0]],"/medicine-market"+path+"&pageSize=1");
    assert.deepEqual(offline.items.map(x=>x.id),[expected]);
  }
  const binary={name:"Binary question?",options:["Yes","No"],correctAnswer:2,idempotencyKey:randomUUID()};
  await call("POST","/questions",{...binary,correctAnswer:3},1,400);
  await call("POST","/owner/questions-batch",{items:[binary]},2,403);
  const imported=await call("POST","/owner/questions-batch",{items:[binary]},1,201);
  assert.equal(imported.items[0].created,true);
  const bid=imported.items[0].card.id;
  const replay=await call("POST","/owner/questions-batch",{items:[binary]},1,201);
  assert.equal(replay.items[0].created,false);
  assert.equal(replay.items[0].card.id,bid);
  assert.equal((await call("GET","/cards/"+bid+"/questions",undefined,2)).question.options.length,2);
  await call("POST","/cards/"+bid+"/answer",{selected:3,revision:1},2,400);
  assert.equal((await call("POST","/cards/"+bid+"/answer",{selected:2,revision:1},2)).correct,true);
  await call("POST","/owner/question-links-batch",{items:[{questionId:bid,targetId:composition.id}]},2,403);
  await call("POST","/owner/question-links-batch",{items:[{questionId:bid,targetId:other.id}]},1,400);
  const links=[{questionId:bid,targetId:composition.id},{questionId:bid,targetId:classification.id}];
  assert.equal((await call("POST","/owner/question-links-batch",{items:links})).created,2);
  assert.equal((await call("POST","/owner/question-links-batch",{items:links})).created,0);
  assert.equal((await call("GET","/cards/"+bid+"/questions",undefined,2)).items.length,2);
  await call("PUT","/cards/"+composition.id+"/questions",{questionId:bid,linked:false},1);
  await call("PUT","/cards/"+classification.id+"/questions",{questionId:bid,linked:false},1);
  const path="/cards/"+question.id;
  const before=await call("GET",path+"/questions",undefined,2);
  assert.equal(before.items.length,3);
  assert.equal(before.question.editor,undefined);
  assert.equal(before.question.answer,null);
  assert.deepEqual(before.question.counts,[]);
  assert.equal((await call("GET",path,undefined,0)).card.data.correctAnswer,undefined);
  await call("POST",path+"/answer",{selected:2,revision:1},1);
  await call("POST",path+"/answer",{selected:3,revision:1},3);
  await call("POST",path+"/answer",{selected:2,revision:1},4);
  assert.equal((await call("GET",path+"/questions",undefined,2)).question.audience,undefined);
  const answer=await call("POST",path+"/answer",{selected:1,revision:1},2);
  assert.deepEqual(answer.audience,{correct:2,incorrect:1});
  assert.deepEqual((await call("GET",path+"/questions",undefined,2)).question.audience,answer.audience);
  const expanded=(await call("GET","/cards/"+composition.id+"/questions?limit=2",undefined,2)).items;
  assert.deepEqual(expanded.find((x:{id:number})=>x.id===question.id).question.audience,answer.audience);
  assert.equal((await call("GET",path+"/questions",undefined,0)).question.audience,undefined);

  assert.equal(answer.correct,false);
  assert.equal(answer.correctText,"B");
  await call("POST",path+"/answer",{selected:2,revision:1},2,409);
  assert.equal(Date.parse(answer.nextAnswerAt)-Date.parse(answer.answeredAt),7*86400000);
  const control=await call("GET","/owner/question-control");
  assert.deepEqual(control,{days:7,revision:1});
  await call("GET","/owner/question-control",undefined,2,403);
  await call("PATCH","/owner/question-control",{days:3,revision:1},2,403);
  await call("PATCH","/owner/question-control",{days:0,revision:1},1,400);
  assert.deepEqual(await call("PATCH","/owner/question-control",{days:3,revision:1}),{days:3,revision:2});
  await call("PATCH","/owner/question-control",{days:2,revision:1},1,409);
  const q2=(await call("POST","/questions",{...payload,name:"Second inline?",source:"مصدر تجريبي — المنشئ: المؤلف الأصلي",idempotencyKey:randomUUID()},1,201)).card;
  const q3=(await call("POST","/questions",{...payload,name:"Third inline?",idempotencyKey:randomUUID()},1,201)).card;
  await call("POST","/cards/"+q3.id+"/answer",{selected:2,revision:1},2);
  const questionCatalog="/cards?kind=question&sort=created&pageSize=2";
  const firstQuestions=await call("GET",questionCatalog,undefined,2);
  const remainingQuestions=await call("GET",questionCatalog+"&page=2",undefined,2);
  assert.deepEqual(firstQuestions.items.map((x:{id:number})=>x.id),[q2.id,q3.id]);
  assert.deepEqual(remainingQuestions.items.map((x:{id:number})=>x.id),[bid,question.id]);
  // Same catalog is not reordered based on another person's answers.
  assert.deepEqual((await call("GET",questionCatalog,undefined,1)).items.map((x:{id:number})=>x.id),[q3.id,q2.id]);
  assert.deepEqual(await call("GET",questionCatalog+"&navigation=true&page=2",undefined,2),
    {ids:[q2.id,q3.id,bid,question.id]});
  for (const user of [0,1]) {
    assert.deepEqual(await call("GET",questionCatalog+"&navigation=true",undefined,user),
      {ids:[q3.id,q2.id,bid,question.id]});
  }
  assert.equal((await call("GET","/cards/"+question.id+"/questions?limit=2",undefined,2)).items.length,0);
  const parent="/cards/"+composition.id+"/questions?limit=2";
  let inline=await call("GET",parent,undefined,2);
  assert.deepEqual(inline.items.map((x:{id:number})=>x.id),[q2.id,q3.id]);
  assert.deepEqual(inline.items[0].question,{options:["A","B","C","D"],revision:1,answer:null,author:"المؤلف الأصلي",citation:"مصدر تجريبي"});
  assert.equal(inline.items[1].question.answer.selected,2);
  assert.equal(inline.items[1].question.author,"Owner");
  assert.ok(inline.nextCursor);
  inline=await call("GET",parent+"&cursor="+encodeURIComponent(inline.nextCursor),undefined,2);
  assert.deepEqual(inline.items.map((x:{id:number})=>x.id),[question.id]);
  assert.equal(inline.nextCursor,null);
  assert.equal((await call("GET",parent,undefined,0)).items[0].question.answer,null);
  await call("PATCH",path+"/question",{name:"Updated?",options:["E","F","G","H"],correctAnswer:4,revision:1},1);
  const after=await call("GET",path+"/questions",undefined,2);
  assert.equal(after.question.revision,2);
  assert.equal(after.question.answer.correctText,"B");
  assert.equal(after.question.editor,undefined);
  assert.equal(after.question.answer.selected,1);
  await call("POST",path+"/answer",{selected:4,revision:2},2,409);
  await db.query("UPDATE market_question_answers SET created_at=now()-interval '3 days 1 minute' WHERE question_id=$1 AND user_id=2",[question.id]);
  await call("POST",path+"/answer",{selected:4,revision:1},2,409);
  const repeated=await call("POST",path+"/answer",{selected:4,revision:2},2);
  assert.equal(repeated.correct,true);
  assert.deepEqual(repeated.audience,{correct:0,incorrect:0});
  assert.equal(Date.parse(repeated.nextAnswerAt)-Date.parse(repeated.answeredAt),3*86400000);
  await call("POST",path+"/answer",{selected:4,revision:2},2,409);
  assert.deepEqual((await db.query("SELECT revision,selected,correct_text FROM market_question_answer_history WHERE question_id=$1 AND user_id=2",[question.id])).rows,
    [{revision:1,selected:1,correct_text:"B"}]);
  await call("PUT","/cards/"+scientific.id+"/questions",{questionId:question.id,linked:false},1);
  assert.equal((await call("GET","/cards/"+scientific.id+"/questions",undefined,0)).items.length,0);
  assert.equal((await call("GET","/cards/"+classification.id+"/questions",undefined,0)).items.length,1);
  await call("PATCH",path+"/archive",{archived:true,revision:(await call("GET",path)).card.revision},1);
  assert.equal((await call("GET","/cards/"+classification.id+"/questions",undefined,0)).items.length,0);
  await t.test("existing name and changed field are distinct; failed saves leave no changes",async()=>{
    const first=await create("composition","Fixture Alpha 500 mg Vial");
    const second=await create("composition","Fixture Beta 500 mg Vial");
    const duplicate=await set(first.id,"name","Fixture Beta 500 mg Vial",first.name,409);
    assert.equal(duplicate.code,"market_duplicate_name");
    assert.equal((await call("GET","/cards/"+first.id)).card.name,first.name);
    assert.equal((await call("GET","/cards/"+second.id)).card.name,second.name);
    const renamed=await set(first.id,"name","Fixture Gamma 500 mg Vial",first.name);
    assert.equal(renamed.card.name,"Fixture Gamma 500 mg Vial");
    const stale=await set(first.id,"name","Fixture Delta 500 mg Vial",first.name,409);
    assert.equal(stale.code,"market_field_changed");
    assert.equal((await call("GET","/cards/"+first.id)).card.name,renamed.card.name);
    const saved=await set(first.id,"name","Fixture Delta 500 mg Vial",renamed.card.name);
    assert.equal(saved.card.name,"Fixture Delta 500 mg Vial");
    const final=await call("GET","/cards/"+first.id);
    assert.equal(final.card.revision,first.revision+2);
    assert.equal(final.contributions.length,3);
  });

  await t.test("bulk scientific inserts initialize statistics and invalidate forward ingredient links", async () => {
    const aliases = [401001, 401002];
    const linked = await create("composition", "Fixture with forward links");
    const unrelated = await create("composition", "Fixture unrelated to forward links");
    await db.query("UPDATE medicine_market_cards SET data=$2::jsonb WHERE id=$1", [linked.id, JSON.stringify({
      ingredients: aliases.map(scientificId => ({ scientificId, strength: "10", unit: "mg" })),
    })]);
    const seedCache = () => db.query("UPDATE market_card_statistics SET relations='{\"cached\":true}',check_after='infinity' WHERE card_id=ANY($1::integer[])", [[linked.id, unrelated.id]]);
    const cached = (ids: number[]) => db.query<{ card_id: number; relations: object | null; due: boolean }>(
      "SELECT card_id,relations,check_after='-infinity' AS due FROM market_card_statistics WHERE card_id=ANY($1::integer[]) ORDER BY card_id", [ids],
    );

    await seedCache();
    await db.query(`WITH created AS (
      INSERT INTO medicine_market_cards(id,kind,name,normalized_name,status,created_by,idempotency_key) OVERRIDING SYSTEM VALUE
      VALUES ($1,'scientific-name','Forward one','forward one','published',1,$3),
             ($2,'scientific-name','Forward two','forward two','published',1,$4)
      RETURNING id
    ) SELECT id FROM created`, [...aliases, randomUUID(), randomUUID()]);
    assert.deepEqual((await cached([linked.id, unrelated.id, ...aliases])).rows, [
      { card_id: linked.id, relations: null, due: true },
      { card_id: unrelated.id, relations: { cached: true }, due: false },
      ...aliases.map(card_id => ({ card_id, relations: null, due: true })),
    ]);

    await seedCache();
    await db.query("UPDATE medicine_market_cards SET archived=true WHERE id=$1", [aliases[0]]);
    assert.deepEqual((await cached([linked.id, unrelated.id])).rows, [
      { card_id: linked.id, relations: null, due: true },
      { card_id: unrelated.id, relations: { cached: true }, due: false },
    ]);
  });

});
