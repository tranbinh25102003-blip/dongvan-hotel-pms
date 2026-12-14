#!/usr/bin/env node
"use strict";
// Read-only release gate. Evidence files remain on the staging machine.
const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto"),util=require("node:util");
const A=require("../control-audit.js"),G=require("../enterprise-report.js"),C=require("../pms-core.js");
const read=file=>JSON.parse(fs.readFileSync(file,"utf8"));
function run(filename){
 const root=path.dirname(path.resolve(filename)), ev=read(filename), result=[],problems=[];
 const version=read(path.join(__dirname,"../version.json"));
 function check(name,passed){result.push({name,passed:Boolean(passed)});if(!passed)problems.push(name);}
 function file(key){
   if(typeof ev.files?.[key]!=="string")throw Error("Thiếu tệp minh chứng "+key);
   return path.resolve(root,ev.files[key]);
 }
 function full(s,gl){
   if(!Array.isArray(s.bookings)||!s.financeState || (gl && (!Array.isArray(s.enterpriseGlState?.entries)||!s.enterpriseGlState?.mapping)))return false;
   return ["transactions","supplierInvoices","reconciliationChecks","openingBalances","cashShifts"].every(k=>Array.isArray(s.financeState[k]));
 }
 check("Đúng build ứng viên",ev.buildId===version.buildId && ev.version===version.appVersion);
 check("Nguồn staging và ngày chốt",ev.environment==="staging" && C.isValidISODate(ev.from) && C.isValidISODate(ev.to) && ev.from<=ev.to && ev.to<=C.getVietnamTodayISO());
 const before=read(file("before")),after=read(file("after")),s=read(file("scenario")),restore=read(file("restored"));
 if(!full(before,true)||!full(after,true)||!full(s,true)||!full(restore,true))throw Error("Ảnh chụp thiếu PMS hoặc sổ cái máy chủ.");
 const same=util.isDeepStrictEqual;
 function baseline(x){return {bookings:x.bookings,finance:x.financeState,operating:x.operatingCosts,gl:x.enterpriseGlState,daily:x.dailyCloses};}
 check("Bảo toàn sổ v2.3 khi nâng cấp",Array.isArray(before.financeState.controlsV23) && Array.isArray(before.dailyCloses) && same(baseline(before),baseline(after)) && Array.isArray(after.ops24Events) && !after.ops24Events.length && Array.isArray(after.ops24Bookings) && !after.ops24Bookings.length);
 check("Phục hồi đúng vận hành, sổ nguồn và GL",same(baseline(s),baseline(restore)) && Array.isArray(s.dailyCloses) && Array.isArray(s.ops24Events) && Array.isArray(s.ops24Bookings) && s.ops24Bookings.length>0 && same(s.ops24Events,restore.ops24Events) && same(s.ops24Bookings,restore.ops24Bookings));
 check("Lô nghiệm thu chứa dữ liệu v2.4",["arrive","move","depart","quote","split","roster","service","net_ota","net_ota_reverse","local_issue","delivery","night_close"].every(k=>s.ops24Events?.some(e=>e.kind===k)));
 const audit=A.audit(s,s.enterpriseGlState,ev.from,ev.to);
 check("Đối chiếu ngân hàng, OTA, tồn kho, quỹ, AR/AP và GL",audit.issues.length===0);
 check("Có nghiệp vụ thực kiểm trong bộ nghiệm thu",["bank","ota","receipt","issue"].every(k=>audit.coverage[k]>0) && audit.reconciliation.length===4);
 const batch=G.buildPmsAutoPostEntries(s,s.enterpriseGlState,{...G.period(ev.to.slice(0,7),"month"),from:ev.from,to:ev.to,months:(()=>{
   const m=[];for(let d=ev.from.slice(0,7)+"-01";d<=ev.to;){m.push(d.slice(0,7));const x=new Date(d+"T00:00:00Z");x.setUTCMonth(x.getUTCMonth()+1);d=x.toISOString().slice(0,10);}return m;})()},{asOfDate:ev.to});
 check("Đồng bộ lại không phát sinh chứng từ mới",batch.sourceMode!=="external_master" && !batch.entries.length && !batch.unresolvedLegacy.length);
 const checks=read(file("stagingTests"));
 const required=["real_gl_roundtrip","locked_period","role_denied","concurrent_writers","retry_after_timeout","atomic_invalid_batch","reverse_source","pwa_upgrade","desktop","mobile","restore_and_rollback","prior_version_regression","v24_move_and_split","v24_night_and_closed_source","v24_net_fee_roundtrip","v24_location_and_partial_receipt","v24_guest_export_permissions","v24_install_and_upgrade_ios_android_windows"];
 for(const k of required){
   const test=checks[k];
   let verified=false;
   if(test?.passed===true && test.buildId===version.buildId && typeof test.log==="string" && /^[0-9a-f]{64}$/.test(test.sha256||"")){
     const bytes=fs.readFileSync(path.resolve(root,test.log));
     verified=bytes.length>0 && crypto.createHash("sha256").update(bytes).digest("hex")===test.sha256;
   }
   check(k,verified);
 }
 return {state:problems.length?"BLOCKED":"READY_FOR_MANAGER_REVIEW",buildId:version.buildId,checks:result,exceptions:audit.issues,reconciliation:audit.reconciliation};
}
if(require.main===module){
 try{
   if(!process.argv[2])throw Error("Cần đường dẫn evidence.json được tạo từ staging thật.");
   const out=run(process.argv[2]);console.log(JSON.stringify(out,null,2));process.exitCode=out.state==="BLOCKED"?1:0;
 }catch(e){console.error(JSON.stringify({state:"BLOCKED",error:e.message}));process.exitCode=1;}
}
module.exports=run;
