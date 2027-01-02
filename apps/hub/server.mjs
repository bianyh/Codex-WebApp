// Private console gateway. Only registered loopback reverse forwards can be reached.
import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const lifetime = 12 * 3600;
const cookieName = "__Host-codex_hub";
const types = { ".js":"text/javascript", ".css":"text/css", ".mjs":"text/javascript", ".html":"text/html; charset=utf-8",
  ".png":"image/png", ".svg":"image/svg+xml", ".woff2":"font/woff2", ".wasm":"application/wasm", ".webmanifest":"application/manifest+json" };

export async function loadDevices(dir) {
  const devices = [];
  for (const file of (await readdir(dir)).sort()) {
    if (!file.endsWith(".json")) continue;
    const device = JSON.parse(await readFile(join(dir,file),"utf8"));
    if (!/^[a-z0-9_-]{1,40}$/.test(device.id) || !device.name || file !== device.id + ".json" ||
        !Number.isInteger(device.port) || device.port < 1024 || device.port > 65535 ||
        !Number.isInteger(device.uid) || devices.some(d => d.port === device.port)) throw Error("Invalid device: " + file);
    devices.push(device);
  }
  return devices;
}

// Refuse a port reoccupied by a different local account while SSH is disconnected.
async function isForward(device) {
  const endpoint = "0100007F:" + device.port.toString(16).toUpperCase().padStart(4,"0");
  return (await readFile("/proc/net/tcp","utf8")).split("\n").some(row => {
    const f = row.trim().split(/\s+/);
    return f[1] === endpoint && f[3] === "0A" && Number(f[7]) === device.uid;
  });
}

const fail = (res,status,message) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8"}).end(JSON.stringify({ok:false,error:{message}}));
};
const json = (res,data) => res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(data));
function requestHeaders(req, token) {
  const headers = {};
  for (const key of ["content-type","content-length","range","if-range","accept","origin","sec-websocket-key","sec-websocket-version","sec-websocket-protocol"]) {
    if (req.headers[key] !== undefined) headers[key] = req.headers[key];
  }
  if (token) headers.cookie = token;
  return headers;
}
function identity(req) {
  return req.headers.cookie?.split(/;\s*/).find(s=>s.startsWith(cookieName+"="))?.slice(cookieName.length+1);
}
const backend = d => "http://127.0.0.1:" + d.port;
async function probe(d) {
  try {
    if (!await isForward(d)) return {};
    const response = await fetch(backend(d)+"/api/healthz",{signal:AbortSignal.timeout(3000), redirect:"error"});
    const { data } = await response.json();
    return { online:true, active:data.activeThreads, version:data.codexVersion, queued:data.queuedTurns };
  } catch { return {}; }
}

export function createHub({origin, web, devices}) {
  const sessions = new Map();
  function closeSession(key) {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    clearTimeout(session.timer);
    for (const socket of session.sockets) socket.destroy();
    for (const [id,cookie] of session.tokens) {
      const node = devices.find(d=>d.id===id);
      if (node) void isForward(node).then(connected => connected && fetch(backend(node)+"/api/auth/logout",{
        method:"POST",headers:{cookie},signal:AbortSignal.timeout(3000),redirect:"error"
      }).then(r=>r.body?.cancel())).catch(()=>{});
    }
  }
  function newSession(req,res) {
    closeSession(identity(req));
    const key = randomBytes(32).toString("base64url");
    const session = { tokens:new Map(), sockets:new Set(), timer:setTimeout(()=>closeSession(key), lifetime*1000).unref() };
    sessions.set(key,session);
    res.setHeader("Set-Cookie",cookieName+"="+key+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="+lifetime);
    return session;
  }
  function route(req) {
    const match = /^\/devices\/([a-z0-9_-]+)(\/.*)$/.exec(req.url);
    const node = match && devices.find(d=>d.id===match[1]);
    return {node, path:match?.[2], session:sessions.get(identity(req))};
  }
  async function serve(req,res) {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("X-Frame-Options","SAMEORIGIN");
    if ((req.headers.origin && req.headers.origin !== origin) ||
      (!["GET","HEAD"].includes(req.method) && req.headers.origin !== origin)) return fail(res,403,"来源无效");
    const url = req.url.split("?")[0];
    const {node,path,session} = route(req);
    const asset = /^\/assets\/[\w.-]+$/.test(url) || url === "/manifest.webmanifest";
    const home = ["/","/hub.js","/hub.css"].includes(url);
    if (home || asset || (session && node && url === "/devices/"+node.id+"/")) {
      const file = home ? join(here,url === "/" ? "index.html" : url) : join(web,asset ? url : "index.html");
      const info = await stat(file).catch(()=>null);
      if (!info?.isFile()) return fail(res,404,"资源不存在");
      res.setHeader("Content-Type",types[extname(file)] ?? "application/octet-stream");
      if (asset) res.setHeader("Cache-Control","public, max-age=3600");
      res.setHeader("Content-Length",info.size);
      createReadStream(file).on("error",()=>res.destroy()).pipe(res);
      return;
    }
    const entry = url === "/hub/login" && req.method === "POST";
    if (!entry && !session) return fail(res,401,"请先登录中台");
    if (url === "/hub/logout" && req.method === "POST") {
      closeSession(identity(req));
      res.setHeader("Set-Cookie",cookieName+"=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0");
      return json(res,{ok:true});
    }
    if (url === "/hub/devices") return json(res,await Promise.all(devices.map(async d=>({
      id:d.id,name:d.name,unlocked:session.tokens.has(d.id),...await probe(d)
    }))));
    const device = entry ? devices.find(d=>d.primary) : node;
    if (!device || (!entry && !path.startsWith("/api/"))) return fail(res,404,"未知设备");
    if (!await isForward(device)) return fail(res,503,"设备离线");
    const uri = entry ? "/api/auth/login" : path;
    if (entry && (!req.headers["content-type"]?.startsWith("application/json") || !Number(req.headers["content-length"]) ||
      Number(req.headers["content-length"]) > 16384)) return fail(res,400,"无效的登录请求");
    const upstream = http.request(backend(device)+uri,{
      method:req.method, agent:false, headers:requestHeaders(req,entry ? null : session.tokens.get(device.id))
    },reply=>{
      const {headers,statusCode} = reply;
      if (uri === "/api/auth/login" && statusCode === 200) {
        const token = headers["set-cookie"]?.find(x=>x.startsWith("codex_console_session="))?.split(";")[0];
        if (!token) {reply.resume();return fail(res,502,"未收到设备会话");}
        (entry ? newSession(req,res) : session).tokens.set(device.id,token);
      }
      if (session && (statusCode===401 || uri==="/api/auth/logout")) session.tokens.delete(device.id);
      for (const key of ["content-type","content-length","content-range","accept-ranges","content-disposition","etag","last-modified"]) {
        if (headers[key] !== undefined) res.setHeader(key,headers[key]);
      }
      if (!headers["content-type"]?.startsWith("application/json")) res.setHeader("Content-Security-Policy","sandbox; default-src 'none'");
      res.writeHead(statusCode);
      reply.on("error",()=>res.destroy()).pipe(res);
    });
    upstream.on("error",()=>fail(res,502,"设备连接中断"));
    res.on("close",()=>{ if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  }
  const server = http.createServer((req,res)=>serve(req,res).catch(()=>fail(res,502,"设备暂不可用")));
  server.requestTimeout = 3600000; // streaming uploads
  server.on("upgrade",(req,socket,head)=>{
    socket.on("error",()=>socket.destroy());
    const {node,path,session} = route(req);
    const token = session?.tokens.get(node?.id);
    if (req.headers.origin !== origin || !token || path !== "/ws" || req.headers.upgrade?.toLowerCase()!=="websocket") return socket.destroy();
    void isForward(node).then(ok=>{
      if (!ok || socket.destroyed || !sessions.has(identity(req))) return socket.destroy();
      const upstream = http.request(backend(node)+"/ws",{agent:false,headers:{
        ...requestHeaders(req,token),connection:"Upgrade",upgrade:"websocket"
      }});
      session.sockets.add(socket);
      socket.on("close",()=>{session.sockets.delete(socket);upstream.destroy();});
      upstream.on("error",()=>socket.destroy());
      upstream.on("response",r=>{r.resume();socket.destroy();});
      upstream.on("upgrade",(reply,peer,rest)=>{
        peer.on("error",()=>socket.destroy());
        peer.on("close",()=>socket.destroy());
        socket.on("close",()=>peer.destroy());
        socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: "+reply.headers["sec-websocket-accept"]+"\r\n\r\n");
        if (head.length) peer.write(head);
        if (rest.length) socket.write(rest);
        peer.pipe(socket).pipe(peer);
      });
      upstream.end();
    }).catch(()=>socket.destroy());
  });
  server.on("close",()=>{ for(const key of sessions.keys()) closeSession(key); });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { HUB_ORIGIN:origin, HUB_WEB:web, HUB_DEVICES:dir, HUB_PORT:port } = process.env;
  if (!origin || !origin.startsWith("https://") || new URL(origin).origin !== origin || !web) throw Error("Invalid hub configuration");
  const devices = await loadDevices(dir);
  if (devices.filter(d=>d.primary).length !== 1) throw Error("Configure one primary device");
  process.on("SIGHUP",()=>void loadDevices(dir).then(next=>{
    if (next.filter(d=>d.primary).length===1 && devices.every(d=>next.some(n=>n.id===d.id && n.port===d.port && n.uid===d.uid))) devices.splice(0,devices.length,...next);
  }).catch(()=>console.error("Invalid device configuration")));
  createHub({origin,web,devices}).listen(Number(port),"127.0.0.1");
}
