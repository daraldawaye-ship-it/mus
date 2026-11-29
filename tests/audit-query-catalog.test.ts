import assert from "node:assert/strict";
import test from "node:test";
import { Router } from "express";
import type { Database } from "../apps/api/src/db.ts";
import { auditPage } from "../apps/api/src/routes-public.ts";
import { apiCatalog } from "../apps/api/src/services/mcp-api.ts";

test("both audit operations advertise the supported filters and scope parameters",()=>{
  const router=Router(), routes=["/audit","/companies/:companyId/audit"] as const;
  for(const route of routes) router.get(route,()=>{});
  for(const [route,pathParams] of [[routes[0],[]],[routes[1],["companyId"]]] as const) {
    const {operations}=apiCatalog(router,{operation:"GET "+route});
    assert.equal(operations.length,1);
    assert.deepEqual(operations[0],{
      operation:"GET "+route,tool:"tijara_api_read",pathParams,
      queryFields:["page","pageSize","q","sort","action","dateFrom","dateTo"],
      source:route===routes[0]?"routes-public.ts":"routes-companies.ts",
    });
  }
});

test("mistyped audit dates fail before querying either scope, while valid filters are applied",async()=>{
  const received:Array<{sql:string,args:unknown[]}>=[], db={
    async query(sql:string,args:unknown[]) {
      received.push({sql,args});
      return {rows:sql.includes("count(")?[{total:0}]:[]};
    },
  } as unknown as Database;
  for (const company of [null,2]) {
    for (const query of [{fromDate:"2026-11-28"},{toDate:"2026-11-28"},{dateFrom:"2026-11-28",toDate:"2026-11-29"}])
      await assert.rejects(auditPage(db,query,company),{status:400,code:"invalid_query"});
    assert.equal(received.length,0);
    await auditPage(db,{dateFrom:"2026-11-28",dateTo:"2026-11-28",action:"user.profile",sort:"id:asc"},company);
    assert.equal(received.length,2);
    for (const {sql,args} of received) {
      assert.match(sql,/a\.company_id IS NOT DISTINCT FROM \$1/);
      assert.match(sql,/a\.action=\$3/);
      assert.match(sql,/\$4::date::timestamp AT TIME ZONE 'Asia\/Aden'/);
      assert.match(sql,/\(\$5::date \+ 1\)::timestamp AT TIME ZONE 'Asia\/Aden'/);
      assert.equal(args[0],company);
      assert.deepEqual(args.slice(2,5),["user.profile","2026-11-28","2026-11-28"]);
    }
    received.length=0;
  }
});
