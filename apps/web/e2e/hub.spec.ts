import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { WebSocketServer } from "ws";
import { createHub } from "../../hub/server.mjs";

test("hub routes two identical thread IDs, WebSockets and files to the selected device only", async ({page}) => {
  test.skip(process.platform !== "linux", "The hub verifies Linux socket ownership");
  const servers: Server[] = [], sockets = new Set<string>(), errors:string[] = [];
  page.on("pageerror",e=>errors.push(e.message));
  const listen = async (server:Server) => {
    servers.push(server);
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    return (server.address() as {port:number}).port;
  };
  async function fake(id:string) {
    const thread = {id:"same",cwd:"/"+id,title:id+" task",status:"completed"};
    const cookie = "codex_console_session="+id;
    const server = createServer(async (req,res)=>{
      const url = req.url!.split("?")[0];
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const reply = (data:unknown)=>res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({ok:true,data}));
      if (req.headers.cookie && req.headers.cookie!==cookie) errors.push("cookie leaked to "+id);
      if (url==="/api/auth/login" && JSON.parse(Buffer.concat(body).toString()).password===id) {
        res.setHeader("Set-Cookie",cookie+"; HttpOnly; Path=/"); return reply({});
      }
      if (url==="/api/healthz") return reply({activeThreads:1,queuedTurns:0,codexVersion:"test"});
      if (req.headers.cookie!==cookie) return res.writeHead(401).end();
      if (url==="/api/auth/me") return reply({authenticated:true});
      if (url==="/api/threads") return reply({threads:[thread],nextCursor:null});
      if (url==="/api/threads/same") return reply({thread,items:[{id:"u",kind:"user",text:id+" message"}],pendingRequests:[]});
      if (url==="/api/fs/upload") return reply({id,body:Buffer.concat(body).toString()});
      if (url==="/api/fs/raw") return res.writeHead(206,{"Content-Range":"bytes 0-1/2"}).end(id);
      if (url.endsWith("/goal")) return reply({goal:null,supported:true});
      reply([]);
    });
    const ws = new WebSocketServer({server});
    ws.on("connection",(client,req)=>{
      if (req.headers.cookie!==cookie) errors.push("wrong ws cookie");
      client.on("message",()=>sockets.add(id));
    });
    return {id,name:id,uid:process.getuid!(),port:await listen(server),primary:id==="aa"};
  }
  try {
    const devices = await Promise.all([fake("aa"),fake("bb")]);
    const web = path.resolve(process.env.CODEX_CONSOLE_BUILD_DIR || ".","dist/web");
    const config = {devices,web,origin:""};
    const hub = createServer();
    const port = await listen(hub);
    await new Promise<void>(r=>hub.close(()=>r()));
    const origin = config.origin = "http://127.0.0.1:"+port;
    const gateway = createHub(config);
    servers.push(gateway);
    gateway.listen(port,"127.0.0.1");
    await once(gateway,"listening");
    expect((await page.request.get(origin+"/hub/devices")).status()).toBe(401);
    await page.goto(origin);
    await page.getByLabel("主设备密码").fill("aa");
    await page.getByText("进入中台").click();
    await page.locator(".row").filter({hasText:"aa task"}).click();
    const a = page.frameLocator('iframe[title="aa"]');
    await expect(a.locator(".user-message")).toContainText("aa message");
    await page.locator("#switch").selectOption("bb");
    const b = page.frameLocator('iframe[title="bb"]');
    await b.locator("#password").fill("bb");
    await b.locator("#password").press("Enter");
    await expect(b.locator(".user-message")).toContainText("bb message");
    await expect.poll(()=>sockets.size).toBe(2);
    const upload = await page.evaluate(async()=> (await fetch("/devices/bb/api/fs/upload",{method:"POST",body:"testfile"})).json());
    expect(upload.data).toEqual({id:"bb",body:"testfile"});
    const file = await page.evaluate(async()=>{
      const response = await fetch("/devices/aa/api/fs/raw",{headers:{Range:"bytes=0-1"}});
      return [response.status, await response.text()];
    });
    expect(file).toEqual([206,"aa"]);
    await page.locator("#home").click();
    await expect(page.locator(".row")).toHaveCount(2);
    await page.locator("#switch").selectOption("aa");
    await expect(a.locator(".user-message")).toContainText("aa message");
    await page.locator("#logout").click();
    await expect(page.locator("#login")).toBeVisible();
    expect(await page.evaluate(async()=>(await fetch("/devices/aa/api/threads")).status)).toBe(401);
    expect(errors).toEqual([]);
  } finally {
    for (const s of servers.reverse()) {s.closeAllConnections();s.close();}
  }
});
