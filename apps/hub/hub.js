const $ = id => document.getElementById(id);
const main = document.querySelector("main");
const node = (tag,text,cls="") => {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = cls;
  return el;
};
const frames = new Map();
const pages = new Map();
let devices = [], current = "", generation = 0, timer;
const active = t => ["running","waiting_input","waiting_approval"].includes(t.status);
const labels = {running:"运行中",waiting_input:"等待输入",waiting_approval:"等待审批",completed:"已完成",failed:"失败",interrupted:"已中止",idle:"空闲"};
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(timer);
  timer = setTimeout(()=>$("toast").hidden=true,3500);
}
function lock() {
  generation++;
  main.hidden = true;
  $("login").hidden = false;
  $("frames").replaceChildren();
  $("frames").hidden=true; $("overview").hidden=false; $("query").value=""; $("more").dataset.paged="";
  frames.clear(); pages.clear(); devices = []; current = "";
  for (const id of ["cards","threads","switch","projects"]) $(id).replaceChildren();
}
async function api(path,body) {
  const res = await fetch(path, {signal:AbortSignal.timeout(15000),...(body ? {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)
  } : {})});
  const data = await res.json().catch(()=>null);
  if (!res.ok) {
    if (res.status===401 && path==="/hub/devices") lock();
    throw Error(data?.error?.message || "连接失败，请重试");
  }
  return data;
}
function openDevice(id, thread) {
  current = id;
  $("switch").value = id;
  $("overview").hidden = !!id;
  $("frames").hidden = !id;
  $("connection").textContent = id ? devices.find(d=>d.id===id)?.online ? "在线" : "离线" : "";
  if (!id) return void refresh();
  let frame = frames.get(id);
  if (!frame) {
    frame = document.createElement("iframe");
    frame.title = devices.find(d=>d.id===id).name;
    frame.allow = "clipboard-read; clipboard-write; fullscreen";
    frames.set(id,frame);
    $("frames").append(frame);
  }
  for (const [key,view] of frames) view.hidden = key !== id;
  if (!frame.getAttribute("src") || thread) {
    frame.src = "/devices/" + id + "/" + (thread ? "?thread=" + encodeURIComponent(thread) : "");
  }
}
function renderDevices() {
  const online = devices.filter(d=>d.online);
  $("counts").textContent = online.length + " / " + devices.length + " 台在线 · " + online.reduce((n,d)=>n+(d.active||0),0) + " 个任务运行中";
  $("cards").replaceChildren();
  $("switch").replaceChildren(new Option("全部设备",""));
  for (const d of devices) {
    const card = node("article","");
    const button = node("button",!d.online ? "等待设备连接" : d.unlocked ? "打开工作台  ↗" : "登录此设备  ↗");
    button.disabled = !d.online;
    button.onclick = ()=>openDevice(d.id);
    card.append(node("small",d.online ? "● 在线   ·   Codex " + d.version : "○ 离线",d.online ? "online" : ""),
      node("b",d.name),node("small",d.online ? d.active + " 运行中   ·   " + d.queued + " 排队" : "正在等待反向连接"),button);
    $("cards").append(card);
    $("switch").add(new Option(d.name + (d.online ? "" : " · 离线"),d.id));
  }
  $("switch").value = current;
  if (current) $("connection").textContent = devices.find(d=>d.id===current)?.online ? "在线" : "离线";
}
const projectKey = (d,t) => JSON.stringify([d.id,t.cwd||""]);
function renderThreads() {
  const q = $("query").value.trim().toLowerCase(), project = $("projects").value;
  const all = devices.flatMap(d=>(pages.get(d.id)?.threads || []).map(t=>({d,t})));
  const projects = new Map(all.filter(({t})=>t.cwd).map(({d,t})=>[projectKey(d,t),d.name+" · "+t.cwd]));
  $("projects").replaceChildren(new Option("全部项目",""));
  for (const [key,title] of projects) $("projects").add(new Option(title,key));
  if (projects.has(project)) $("projects").value = project;
  const list = $("threads");
  list.replaceChildren();
  for (const {d,t} of all.sort((a,b)=>(b.t.updatedAt||"").localeCompare(a.t.updatedAt||""))) {
    if ($("projects").value && projectKey(d,t) !== $("projects").value) continue;
    if ($("running").ariaPressed==="true" && !active(t)) continue;
    if (![d.name,t.title,t.cwd,t.id].join(" ").toLowerCase().includes(q)) continue;
    const row = node("button","","row");
    const title = node("span",t.title || "未命名会话");
    title.append(node("small", t.cwd || "默认工作区"));
    row.append(title,node("span",d.name),node("span",labels[t.status] || "—",active(t) ? "online" : ""),
      node("time",t.updatedAt ? new Date(t.updatedAt).toLocaleString("zh-CN",{hour12:false}) : ""));
    row.onclick = ()=>openDevice(d.id,t.id);
    list.append(row);
  }
  if (!list.childElementCount) list.append(node("p","暂无匹配的会话。可打开设备登录或新建会话。"));
  $("more").hidden = ![...pages.values()].some(page=>page.nextCursor);
}
async function load(d,more,gen) {
  const old = pages.get(d.id);
  if (!d.online || !d.unlocked) { pages.delete(d.id); return; }
  if (more && !old?.nextCursor) return;
  const params = new URLSearchParams({page:"true"});
  if (more) params.set("cursor",old.nextCursor);
  try {
    const {data} = await api("/devices/"+d.id+"/api/threads?"+params);
    if (gen !== generation) return;
    const combined = more ? [...old.threads,...data.threads] : data.threads;
    pages.set(d.id,{threads:[...new Map(combined.map(t=>[t.id,t])).values()],nextCursor:data.nextCursor});
  } catch (e) { if(gen===generation) toast(d.name+" · "+e.message); }
}
async function refresh(more=false,poll=false) {
  const gen = ++generation;
  try {
    const rows = await api("/hub/devices");
    if (gen !== generation) return;
    devices = rows; main.hidden=false; $("login").hidden=true;
    renderDevices();
    if (!current && !(poll && $("more").dataset.paged)) {
      $("more").dataset.paged = more ? "yes" : "";
      await Promise.all(devices.map(d=>load(d,more,gen)));
      if (gen===generation) renderThreads();
    }
  } catch(e) {
    if (main.hidden) { $("login").hidden=false; if(e.message!=="请先登录中台") $("error").textContent=e.message; }
    else toast(e.message);
  }
}
$("login").onsubmit = async event => {
  event.preventDefault();
  const button = event.target.querySelector("button");
  button.disabled=true; $("error").textContent="";
  try {
    await api("/hub/login",{password:$("password").value});
    $("password").value="";
    await refresh();
  } catch(e) { $("error").textContent=e.message; }
  finally { button.disabled=false; }
};
$("logout").onclick = async ()=> {
  try { await api("/hub/logout",{}); location.replace("/"); } catch(e) { toast(e.message); }
};
$("home").onclick = ()=>openDevice("");
$("switch").onchange = e=>openDevice(e.target.value);
$("refresh").onclick = ()=>{ if (current) frames.get(current).contentWindow.location.reload(); else refresh(); };
$("query").oninput = renderThreads;
$("projects").onchange = renderThreads;
$("running").onclick = ()=>{ $("running").ariaPressed=String($("running").ariaPressed!=="true");renderThreads(); };
$("more").onclick = ()=>refresh(true);
setInterval(()=>{ if (!document.hidden && !main.hidden) refresh(false,true); },20000);
refresh();
