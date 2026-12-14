#!/usr/bin/env python3
"""Download exactly the 197 public YSBDA PDF links; every company retained."""
from __future__ import annotations
import csv
import hashlib
import json
import os
import re
import sys
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from urllib.parse import quote, urlsplit, urlunsplit
import requests

ROOT=Path(__file__).resolve().parents[1]
SOURCE=ROOT/"reference"/"ysbda-drugs-10pages-197.json"
OUT=ROOT/"out_ysbda"
PDF_DIR=OUT/"files"
UA="Mozilla/5.0 (compatible; Alraesy-PublicArchive/1.0; public document retrieval)"
EXPECTED=197

def validate_manifest(entries):
    assert len(entries)==EXPECTED, f"Expected {EXPECTED} entries, got {len(entries)}"
    assert sorted(x["index"] for x in entries)==list(range(1,EXPECTED+1)), "Missing/duplicate index"
    assert len({x["url"] for x in entries})==EXPECTED, "Duplicate source PDF URL"
    for i,x in enumerate(entries,1):
        assert x["page"]==(i-1)//20+1
        url=urlsplit(x["url"])
        assert url.scheme=="https" and url.hostname=="egateway-ysbda.com"
        assert url.path.startswith("/wp-content/uploads/") and url.path.lower().endswith(".pdf")
        assert x["company"] and len(x["company"])<300

def slug(text):
    cleaned=re.sub(r'[\\/:*?"<>|\x00-\x1f]+',"-",text)
    cleaned=re.sub(r'\s+'," ",cleaned).strip(" .-_")
    return cleaned[:105] or "unnamed"

def path_for(x):
    return Path(f"صفحة_{x['page']:02d}")/f"{x['index']:03d} - {slug(x['company'])}.pdf"

def get_pdf(x):
    rel=path_for(x)
    destination=PDF_DIR/rel
    destination.parent.mkdir(parents=True,exist_ok=True)
    url=urlsplit(x["url"])
    encoded=urlunsplit((url.scheme,url.netloc,quote(url.path,safe="/%()-._"),url.query,url.fragment))
    errors=[]
    for attempt in range(1,5):
        try:
            response=requests.get(encoded,headers={
                "User-Agent":UA,
                "Accept":"application/pdf,application/octet-stream,*/*",
                "Referer":"https://egateway-ysbda.com/drugs/",
            },timeout=(20,85),allow_redirects=True)
            response.raise_for_status()
            data=response.content
            if not data.startswith(b"%PDF-") or len(data)<512:
                raise ValueError(f"Invalid PDF response ({len(data)} bytes, {data[:70]!r})")
            # Do not overwrite an already valid file for another company
            destination.write_bytes(data)
            return {
                **x,"file":str(rel),"status":"saved","bytes":len(data),
                "sha256":hashlib.sha256(data).hexdigest(),"http_status":response.status_code,
                "final_url":response.url,"attempts":attempt
            }
        except Exception as exc:
            errors.append(f"{type(exc).__name__}: {exc}")
            time.sleep(min(2**(attempt-1),8))
    return {**x,"file":str(rel),"status":"failed","error":"; ".join(errors[-2:])}

def main():
    manifest=json.loads(SOURCE.read_text(encoding="utf-8"))
    entries=manifest["entries"]
    validate_manifest(entries)
    OUT.mkdir(exist_ok=True)
    results=[]
    workers=int(os.environ.get("YSBDA_WORKERS","6"))
    with ThreadPoolExecutor(max_workers=max(1,min(workers,10))) as pool:
        futures={pool.submit(get_pdf,x):x["index"] for x in entries}
        for f in as_completed(futures):
            item=f.result()
            results.append(item)
            print(f"[{len(results):03d}/{EXPECTED}] {item['index']:03d} {item['status']} {item['company']}",flush=True)
    results.sort(key=lambda x:x["index"])
    successful=[r for r in results if r["status"]=="saved"]
    failed=[r for r in results if r["status"]!="saved"]
    report={"expectedCompanies":EXPECTED,"pages":10,"savedPdfCount":len(successful),
            "failedCount":len(failed),"failed":failed,"entries":results}
    (OUT/"download_report.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
    with (OUT/"company_register.csv").open("w",encoding="utf-8-sig",newline="") as f:
        writer=csv.DictWriter(f,fieldnames=["index","page","company","url","file","status","bytes","sha256","error"],extrasaction="ignore")
        writer.writeheader()
        for x in results: writer.writerow(x)
    archive=OUT/"YSBDA_10_Pages_197_Companies_PDF.zip"
    with zipfile.ZipFile(archive,"w",compression=zipfile.ZIP_DEFLATED,compresslevel=1,allowZip64=True) as z:
        z.write(OUT/"company_register.csv","company_register.csv")
        z.write(OUT/"download_report.json","download_report.json")
        for x in successful:
            path=PDF_DIR/x["file"]
            z.write(path,x["file"])
    with zipfile.ZipFile(archive) as z:
        bad=z.testzip()
        if bad: raise RuntimeError(f"archive corruption: {bad}")
        pdfs=[n for n in z.namelist() if n.lower().endswith(".pdf")]
        assert len(pdfs)==len(successful)
    print(json.dumps({"expected":EXPECTED,"saved":len(successful),"failed":len(failed),
      "zip_bytes":archive.stat().st_size,"file":str(archive)},ensure_ascii=False))
    if failed:
        sys.exit(1)

if __name__=="__main__":
    main()
