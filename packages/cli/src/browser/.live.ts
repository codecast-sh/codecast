import { CdpConnection } from "./cdp.js";
const c = await CdpConnection.fromPort(37023, 15_000);
const { targetInfos } = await c.send<any>("Target.getTargets", {});
const sw = targetInfos.find((t: any) => t.type === "service_worker" && t.url.endsWith("/background.js"));
const { sessionId } = await c.send<any>("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
const ev = async (e: string, ms = 30_000) => { const r = await c.send<any>("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }, sessionId, ms); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description)); return r.result.value; };
console.log("windows", JSON.stringify(await ev(`chrome.windows.getAll({populate:true}).then(ws=>ws.map(w=>({id:w.id,state:w.state,focused:w.focused,type:w.type,b:[w.left,w.top,w.width,w.height],tabs:w.tabs.map(t=>[t.id,t.active?"ACTIVE":"",t.discarded?"disc":"",(t.url||"").slice(0,40)].join(" "))})))`)));
const cap = (id: number) => ev(`(async()=>{const s=Date.now();const r=await Promise.race([chrome.debugger.sendCommand({tabId:${id}},"Page.captureScreenshot",{format:"jpeg"}).then(r=>"ok "+r.data.length,e=>"ERR "+e.message),new Promise(r=>setTimeout(()=>r("TIMEOUT"),6000))]);return r+" "+(Date.now()-s)+"ms"})()`);
const url = "data:text/html,<title>jx7frf8 probe</title><h1>probe</h1>";
const made: number[] = [];
try {
  for (const mode of ["background", "window+group", "background", "window+group"]) {
    const id = await ev(mode === "background"
      ? `chrome.tabs.create({url:${JSON.stringify(url)},active:false}).then(t=>t.id)`
      : `chrome.windows.create({url:${JSON.stringify(url)},focused:false,type:"normal"}).then(async w=>{const t=w.tabs[0];await chrome.tabs.group({tabIds:[t.id],createProperties:{windowId:w.id}});return t.id})`);
    made.push(id);
    await ev(`chrome.debugger.attach({tabId:${id}},"1.3").then(()=>chrome.debugger.sendCommand({tabId:${id}},"Emulation.setFocusEmulationEnabled",{enabled:true})).then(()=>1)`);
    await new Promise(r => setTimeout(r, 1000));
    console.log(mode, await ev(`chrome.tabs.get(${id}).then(t=>"active="+t.active+" win="+t.windowId)`), await cap(id), "|", await cap(id));
  }
  console.log("all four again:"); for (const id of made) console.log(id, await cap(id));
} finally { for (const id of made) await ev(`chrome.tabs.remove(${id}).then(()=>1,()=>0)`); c.close(); }
process.exit(0);
