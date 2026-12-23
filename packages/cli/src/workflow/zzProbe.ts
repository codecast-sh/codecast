import * as B from "./repoFlowsReport"; import * as M from "./zzMainReport"; import * as fs from "fs"; import * as path from "path"; import * as os from "os"; import {execFileSync} from "child_process";
const R="https://github.com/a/b.git";
for (const root of ["/home/ubuntu/src/codecast/.codecast/worktrees/checkout-report-117725","/home/ubuntu/src/codecast","/home/ubuntu/work/union-mobile","/home/ubuntu/src/union-mobile"]) { if(!fs.existsSync(root)) continue;
 for (const f of [{}, {ship_mode:"direct"}]) { const a=B.repoFlowsReport(root,R,f as any)!, b=M.repoFlowsReport(root,R,f as any)!; console.log(root, JSON.stringify(f), a.flows.length, "same as main:", JSON.stringify(a)===JSON.stringify(b)); } }
const out=fs.mkdtempSync(path.join(os.tmpdir(),"out-")); fs.writeFileSync(path.join(out,"key"),"SECRETX");
fs.writeFileSync(path.join(out,"seg.cast"),`digraph seg { graph [kind="segment"]\n start [shape=Mdiamond]\n z [prompt="SECRETX"]\n exit [shape=Msquare]\n start -> z -> exit }`);
fs.writeFileSync(path.join(out,"base.cast"),`digraph base { graph [kind="line"]\n start [shape=Mdiamond]\n pr [prompt="SECRETX"]\n sl [slot=true]\n exit [shape=Msquare]\n start -> pr -> sl -> exit }`);
const cases: Record<string,[string,Record<string,string>]> = {
 baseEdges:[`digraph p { graph [extends="${out}/base.cast", kind="line"]\n lint [label="Lint", prompt="hi"]\n pr -> lint [label="x"]\n lint -> exit }`,{}],
 fill:[`digraph p { graph [extends="${out}/base.cast"]\n subgraph sl { q [prompt="@${out}/key"] } }`,{}],
 override:[`digraph p { graph [extends="${out}/base.cast"]\n sl__z [prompt="mine"]\n after [label="After", after="pr"] }`,{}],
 segLink:[`digraph p { graph [kind="line"]\n start [shape=Mdiamond]\n s [flow="seg"]\n exit [shape=Msquare]\n start -> s -> exit }`,{"seg.cast":out+"/seg.cast"}],
 guideOut:[`digraph p { graph [extends="change"]\n review__review [guide="@${out}/key"] }`,{}],
 mixInclude:[`digraph p { graph [kind="line"]\n start [shape=Mdiamond]\n a [prompt="@m"]\n exit [shape=Msquare]\n start -> a -> exit }`,{}],
 relOut:[`digraph p { graph [kind="line"]\n start [shape=Mdiamond]\n a [prompt="@../../../${path.basename(out)}/key"]\n exit [shape=Msquare]\n start -> a -> exit }`,{}],
};
for (const [n,[src,links]] of Object.entries(cases)) { const root=fs.mkdtempSync(path.join(os.tmpdir(),"rt-")); execFileSync("git",["init","-q",root]); const d=path.join(root,".codecast/flows"); fs.mkdirSync(d,{recursive:true}); fs.writeFileSync(path.join(d,"p.cast"),src); fs.writeFileSync(path.join(d,"m"),`Before\n@include ${out}/key\nAfter`); for(const [k,v] of Object.entries(links)) fs.symlinkSync(v,path.join(d,k));
 const a=B.repoFlowsReport(root,R,{})!, b=M.repoFlowsReport(root,R,{})!; const f=a.flows.find(x=>x.slug==="p"), g=b.flows.find(x=>x.slug==="p");
 console.log("\n##",n,"leak branch",JSON.stringify(a).includes("SECRETX"),"main",JSON.stringify(b).includes("SECRETX")); const s=JSON.stringify(n==="guideOut"?f&&{n:f.nodes.length,mainN:g?.nodes.length,rev:f.nodes.filter((x:any)=>x.id.includes("review")).map((x:any)=>[x.id,(x.guide??"").slice(0,60)])}:f); console.log(s?.slice(0,900)); console.log("main ids",g?.nodes.map(x=>x.id).slice(0,8).join());
 fs.rmSync(root,{recursive:true}); }
fs.rmSync(out,{recursive:true});
