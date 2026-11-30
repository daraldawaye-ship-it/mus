import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";

test("market statistics, moderation, rolling opens, linked cards and weekly repair", async () => {
  const db = new PGlite();
  const one = async (sql,args=[]) => (await db.query(sql,args)).rows[0];
  const migrate = async file => db.exec(await readFile(new URL("../market-migrations/"+file,import.meta.url),"utf8"));
  const card = async (kind,name,data={}) => (await one(
    "INSERT INTO medicine_market_cards(kind,name,normalized_name,data,status,created_by,idempotency_key) VALUES($1,$2,$2,$3,'published',1,$4) RETURNING id",
    [kind,name,JSON.stringify(data),randomUUID()])).id;
  const stats = id => one("SELECT opens::int,comments::int,likes::int,coalesce(relations,market_relation_counts(card_id)) links FROM market_card_statistics WHERE card_id=$1",[id]);
  const ratings = async id => {
    const row = await one("SELECT rating_count::int count,rating_total::int total,rating_average::text average FROM market_card_statistics WHERE card_id=$1",[id]);
    return { count: row.count, total: row.total, average: row.average === null ? null : Number(row.average) };
  };
  const comment = async (id,status) => (await one("INSERT INTO medicine_market_comments(card_id,author_id,text,status,idempotency_key) VALUES($1,1,'test',$2,$3) RETURNING id",[id,status,randomUUID()])).id;
  const open = async (id,user,key=randomUUID()) => Number((await one("SELECT market_record_open($1,$2,$3) n",[id,user,key])).n);
  const check = async () => one("SELECT market_check_statistics(100)");
  try {
    await migrate("001_market.sql");
    await db.exec("INSERT INTO users VALUES(1,'Tester'),(2,'Second')");
    const sci = await card("scientific-name","A");
    const comp = await card("composition","C",{ingredients:[{scientificId:sci},{scientificId:String(sci)}]});
    const agent = await card("agent","Agent");
    const maker = await card("manufacturer","Manufacturer");
    const linked={compositionId:comp,agentId:agent,manufacturerId:maker};
    const first = await card("medicine","M1",linked);
    await comment(first,"approved");
    await db.query("INSERT INTO medicine_market_reactions(card_id,user_id,liked,rating) VALUES($1,1,true,4)",[first]);
    await db.exec("BEGIN");
    await migrate("20261116_card_statistics.sql");
    await migrate("20261117_card_rating_statistics.sql");
    await migrate("20261127_agent_manufacturer_statistics.sql");
    await db.exec("COMMIT");
    const second = await card("medicine","M2",linked);
    assert.deepEqual((await stats(comp)).links,{medicines:2,agents:1,manufacturers:1,scientificNames:1});
    assert.deepEqual((await stats(agent)).links,{medicines:2,compositions:1,manufacturers:0},
      "A product relation does not establish a direct agency link");
    const secondAgent = await card("agent","Another agent");
    await db.query("UPDATE medicine_market_cards SET data=jsonb_build_object('agentId',$1::integer) WHERE id=$2",[agent,maker]);
    const otherMaker = await card("manufacturer","Other manufacturer",{agentId:String(agent)});
    const allMakers = async id => (await db.query("SELECT id,name FROM market_agent_manufacturers($1) ORDER BY id",[id])).rows;
    assert.deepEqual(await allMakers(agent),[{id:maker,name:"Manufacturer"},{id:otherMaker,name:"Other manufacturer"}]);
    assert.equal((await stats(agent)).links.manufacturers,2);
    await check();
    await db.query("UPDATE medicine_market_cards SET data=jsonb_build_object('agentId',$1::integer) WHERE id=$2",[secondAgent,otherMaker]);
    assert.equal((await stats(agent)).links.manufacturers,1);
    assert.equal((await stats(secondAgent)).links.manufacturers,1);
    await check();
    await db.query("UPDATE medicine_market_cards SET status='pending' WHERE id=$1",[otherMaker]);
    assert.deepEqual(await allMakers(secondAgent),[]);
    assert.equal((await stats(secondAgent)).links.manufacturers,0);
    assert.deepEqual((await stats(sci)).links,{medicines:2,compositions:1});
    assert.deepEqual((await stats(maker)).links,{medicines:2});
    assert.deepEqual(await stats(first),{opens:0,comments:1,likes:1,links:{}});
    assert.deepEqual(await ratings(first),{count:1,total:4,average:4});
    assert.deepEqual(await ratings(second),{count:0,total:0,average:null});
    await check();
    const newer = await card("composition","Other");
    await db.query("UPDATE medicine_market_cards SET data=jsonb_set(data,'{compositionId}',$1::jsonb) WHERE id=$2",[String(newer),second]);
    assert.equal((await stats(comp)).links.medicines,1);
    assert.equal((await stats(newer)).links.medicines,1);
    assert.equal((await stats(agent)).links.compositions,2);
    assert.equal((await stats(sci)).links.medicines,1);
    await check();
    await db.query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[maker]);
    assert.equal((await stats(comp)).links.manufacturers,0);
    assert.deepEqual(await allMakers(agent),[]);
    assert.equal((await stats(agent)).links.manufacturers,0);
    await db.query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[comp]);
    assert.deepEqual((await stats(sci)).links,{medicines:0,compositions:0});
    assert.equal((await stats(agent)).links.compositions,1);
    await db.query("UPDATE medicine_market_cards SET archived=false WHERE id=$1",[comp]);
    assert.equal((await stats(sci)).links.medicines,1);
    await db.query("UPDATE medicine_market_cards SET data='{}' WHERE id=$1",[comp]);
    assert.equal((await stats(comp)).links.scientificNames,0);
    assert.equal((await stats(sci)).links.medicines,0);
    const pending=await comment(first,"pending");
    assert.equal((await stats(first)).comments,1);
    await db.query("UPDATE medicine_market_comments SET status='approved' WHERE id=$1",[pending]);
    await db.query("UPDATE medicine_market_comments SET status='approved' WHERE id=$1",[pending]);
    assert.equal((await stats(first)).comments,2);
    await db.query("UPDATE medicine_market_comments SET status='rejected' WHERE id=$1",[pending]);
    assert.equal((await stats(first)).comments,1);
    await db.query("UPDATE medicine_market_reactions SET liked=false WHERE card_id=$1",[first]);
    assert.equal((await stats(first)).likes,0);
    assert.deepEqual(await ratings(first),{count:1,total:4,average:4},
      "Unliking never changes a rating");
    await db.query("INSERT INTO medicine_market_reactions(card_id,user_id,liked,rating) VALUES($1,2,false,2)",[first]);
    assert.deepEqual(await ratings(first),{count:2,total:6,average:3});
    await db.query("UPDATE medicine_market_reactions SET rating=5 WHERE card_id=$1 AND user_id=2",[first]);
    assert.deepEqual(await ratings(first),{count:2,total:9,average:4.5});
    await db.query("UPDATE medicine_market_reactions SET rating=NULL WHERE card_id=$1 AND user_id=1",[first]);
    assert.deepEqual(await ratings(first),{count:1,total:5,average:5});
    await db.query("DELETE FROM medicine_market_reactions WHERE card_id=$1 AND user_id=2",[first]);
    assert.deepEqual(await ratings(first),{count:0,total:0,average:null});
    await db.query("INSERT INTO medicine_market_reactions(card_id,user_id,liked,rating) VALUES($1,2,false,3)",[first]);
    assert.deepEqual(await ratings(first),{count:1,total:3,average:3});
    const firstKey = randomUUID(), suppressed = randomUUID();
    assert.equal(await open(first,1,firstKey),1);
    assert.equal(await open(first,1,firstKey),1);
    await db.query("UPDATE market_card_open_events SET opened_at=clock_timestamp()-interval '59 minutes' WHERE card_id=$1 AND counted",[first]);
    assert.equal(await open(first,1,suppressed),1);
    assert.equal(await open(first,2),2);
    assert.equal(await open(second,1),1);
    await db.query("UPDATE market_card_open_events SET opened_at=clock_timestamp()-interval '60 minutes' WHERE card_id=$1 AND user_id=1 AND counted",[first]);
    assert.equal(await open(first,1,suppressed),2);
    assert.equal(await open(first,1),3);
    await db.query("UPDATE market_card_statistics SET opens=99,comments=99,likes=99,rating_count=99,rating_total=99,relations='{}',check_after=now() WHERE card_id IN ($1,$2)",[first,agent]);
    await check();
    assert.deepEqual(await stats(first),{opens:3,comments:1,likes:0,links:{}});
    assert.deepEqual(await ratings(first),{count:1,total:3,average:3},
      "Seven-day reconciliation restores true rating statistics");
    assert.equal((await stats(agent)).links.compositions,2);
    assert.equal((await one("SELECT count(*)::int n FROM market_card_statistics WHERE check_after<now()+interval '6 days'")).n,0);
  } finally { await db.close(); }
});

test("extended market relations backfill and refresh without duplicate or private links", async () => {
  const db = new PGlite();
  const migrate = async file => db.exec(await readFile(new URL("../market-migrations/"+file,import.meta.url),"utf8"));
  const query = (sql,args=[]) => db.query(sql,args);
  const one = async (sql,args=[]) => (await query(sql,args)).rows[0];
  const card = async (kind,name,data={},status="published") => (await one(
    "INSERT INTO medicine_market_cards(kind,name,normalized_name,data,status,created_by,idempotency_key) VALUES($1,$2,$2,$3,$4,1,$5) RETURNING id",
    [kind,name,JSON.stringify(data),status,randomUUID()])).id;
  const row = id => one("SELECT relations, COALESCE(relations,market_relation_counts(card_id)) counts FROM market_card_statistics WHERE card_id=$1",[id]);
  const check = () => query("SELECT market_check_statistics(100)");
  try {
    for (const m of ["001_market.sql","20261116_card_statistics.sql","20261117_card_rating_statistics.sql",
      "20261120_drug_classification.sql","20261127_agent_manufacturer_statistics.sql","20261130_market_questions.sql"])
      await migrate(m);
    await db.exec("INSERT INTO users VALUES(1,'Owner')");
    const a=await card("drug-classification","A"), b=await card("drug-classification","B");
    const sci=await card("scientific-name","S");
    const c=await card("composition","C",{drugClassificationId:String(a)});
    const c2=await card("composition","C2",{drugClassificationId:a});
    const m=await card("medicine","M",{compositionId:c});
    const m2=await card("medicine","M2",{compositionId:c2});
    const rx=await card("prescription","Rx",{prescriptionLines:[m,null,{kind:"medicine",id:m},{kind:"composition",id:c}]});
    await card("prescription","Rx draft",{prescriptionLines:[m]},"pending");
    await card("prescription","Malformed Rx",{prescriptionLines:"legacy invalid"});
    const q=await card("question","Q");
    await query("INSERT INTO market_question_content(card_id,options,correct_answer) VALUES($1,'[\"A\",\"B\",\"C\",\"D\"]',1)",[q]);
    await query("INSERT INTO market_question_links SELECT $1,unnest($2::int[])",[q,[a,sci,c]]);
    await check();
    assert.deepEqual((await one("SELECT relations FROM market_card_statistics WHERE card_id=$1",[m])).relations,{});
    await migrate("20261201_card_extended_relation_statistics.sql");

    assert.deepEqual(await row(m),{relations:null,counts:{prescriptions:1}});
    assert.equal((await row(m2)).counts.prescriptions,0);
    assert.equal((await row(c)).counts.questions,1);
    assert.equal((await row(sci)).counts.questions,1);
    assert.deepEqual((await row(a)).counts,{compositions:2,medicines:2,questions:1});
    await check();
    assert.deepEqual((await row(a)).relations,{compositions:2,medicines:2,questions:1});
    assert.equal((await row(m)).relations.prescriptions,1);
    await query("UPDATE medicine_market_cards SET data=jsonb_build_object('prescriptionLines',jsonb_build_array($1::int)) WHERE id=$2",[m2,rx]);
    assert.equal((await row(m)).counts.prescriptions,0);
    assert.equal((await row(m2)).counts.prescriptions,1);
    await check();
    await query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[rx]);
    assert.equal((await row(m2)).counts.prescriptions,0);
    await query("UPDATE medicine_market_cards SET archived=false WHERE id=$1",[rx]);
    assert.equal((await row(m2)).counts.prescriptions,1);
    await query("UPDATE market_question_links SET target_id=$1 WHERE question_id=$2 AND target_id=$3",[b,q,a]);
    assert.equal((await row(a)).counts.questions,0);
    assert.equal((await row(b)).counts.questions,1);
    await check();
    await query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[q]);
    for (const id of [b,c,sci]) assert.equal((await row(id)).counts.questions,0);
    await query("UPDATE medicine_market_cards SET archived=false WHERE id=$1",[q]);
    assert.equal((await row(c)).counts.questions,1);
    await query("DELETE FROM market_question_links WHERE question_id=$1 AND target_id=$2",[q,c]);
    assert.equal((await row(c)).counts.questions,0);
    await check();
    await query("UPDATE medicine_market_cards SET data=jsonb_build_object('drugClassificationId',$1::int) WHERE id=$2",[b,c]);
    assert.deepEqual((await row(a)).counts,{compositions:1,medicines:1,questions:0});
    assert.deepEqual((await row(b)).counts,{compositions:1,medicines:1,questions:1});
    await check();
    await query("UPDATE medicine_market_cards SET data=jsonb_build_object('compositionId',$1::int) WHERE id=$2",[c,m2]);
    assert.equal((await row(a)).counts.medicines,0);
    assert.equal((await row(b)).counts.medicines,2);
    await check();
    await query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[m2]);
    assert.equal((await row(b)).counts.medicines,1);
    await check();
    await query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[c]);
    assert.deepEqual((await row(b)).counts,{compositions:0,medicines:0,questions:1});
    await query("UPDATE medicine_market_cards SET archived=false WHERE id=$1",[c]);
    assert.deepEqual((await row(b)).counts,{compositions:1,medicines:1,questions:1});
    await check();
    assert.deepEqual((await row(b)).relations,{compositions:1,medicines:1,questions:1});
  } finally { await db.close(); }
});
