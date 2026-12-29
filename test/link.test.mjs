import { test, expect } from "bun:test";
import { startApp } from "../index.mjs";
import {
  mkdtempSync,
  readFileSync,
  existsSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

function port() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const n = server.port;
  server.stop(true);
  return n;
}

async function waitFor(f, title) {
  for (let i = 0; i < 230; i++) {
    if (await f()) return;
    await Bun.sleep(180);
  }
  throw Error(title);
}

const exe = process.env.LINK_TEST_MAGPIE;
test.skipIf(!exe)(
  "两套隔离 Magpie 配置，真实 CLI 创建、刷新、撤销授权及供应商",
  async () => {
    const base = resolve(".artifacts");
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, "e2e-"));
    const children = [],
      apps = [];
    function start(bin, args, env) {
      const program = args[0] === "serve" ? bin.replace(/magpie\.com$/i, "magpie.exe") : bin;
      const proc = spawn(program, args, {
        env,
        windowsHide: true,
        stdio: bin === exe ? "ignore" : "inherit",
      });
      children.push(proc);
      return proc;
    }
    function config(role, port) {
      const home = join(dir, role);
      mkdirSync(home);
      return {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALAPPDATA: home,
        APPDATA: home,
        XDG_CONFIG_HOME: home,
        XDG_CACHE_HOME: home,
        MAGPIE_EXE: exe,
        MAGPIE_ADDR: "127.0.0.1:" + port,
      };
    }
    const token = randomBytes(32).toString("hex");
    const endpoint = "127.0.0.1:" + port();
    const gateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(r) {
        if (r.url.includes("models"))
          return Response.json({
            object: "list",
            data: ["sample", "second"].map((id) => ({ id, object: "model" })),
          });
        const body = await r.json();
        return Response.json({
          id: "chatcmpl-demo",
          object: "chat.completion",
          created: 1,
          model: body.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "reply-" + body.messages.at(-1).content,
              },
              finish_reason: "stop",
            },
          ],
        });
      },
    });
    try {
      start(resolve("bin/link-relay.exe"), [], {
        ...process.env,
        LINK_RELAY_TOKEN: token,
        LINK_LISTEN: endpoint,
      });
      const office = config("office", port()),
        home = config("home", port());
      await waitFor(
        () =>
          fetch("http://" + endpoint + "/healthz")
            .then((r) => r.ok)
            .catch(() => false),
        "中继未启动",
      );
      const cli = start(
        exe,
        [
          "provider",
          "add",
          "demo",
          "url=http://127.0.0.1:" + gateway.port + "/v1",
          "key=local-demo-only",
          "models=sample,second",
        ],
        office,
      );
      await waitFor(() => cli.exitCode !== null, "模拟供应商未创建");
      expect(cli.exitCode).toBe(0);
      for (const args of [
        ["provider", "listed", "demo", "no"],
        ["group", "add", "standard", "models=demo/sample"],
      ]) {
        const task = start(exe, args, office);
        await waitFor(() => task.exitCode !== null, args.join(" "));
        expect(task.exitCode).toBe(0);
      }
      expect(
        existsSync(join(office.HOME, "magpie", "providers.json")),
      ).toBeTrue();
      start(exe, ["serve"], office);
      await waitFor(
        () =>
          fetch("http://" + office.MAGPIE_ADDR + "/v1/models")
            .then((r) => r.ok)
            .catch(() => false),
        "隔离网关未启动",
      );
      function app(env) {
        const instance = startApp({ pagePort: 0, listenPort: port() }, env);
        apps.push(instance);
        return (value) =>
          instance.link.call(
            typeof value === "string" ? { action: value } : value,
          );
      }
      const a = app(office),
        b = app(home);
      expect((await a("status")).phase).toBe("idle");
      const requests = await Promise.all([
        a("status"),
        a("catalog"),
        a("status"),
      ]);
      expect(requests[0].phase).toBe("idle");
      expect(requests[1]).toContain("demo/sample");
      expect(requests[2].phase).toBe("idle");
      await expect(
        a({
          action: "create",
          relay: "ws://" + endpoint + "/ws",
          token,
          models: [],
        }),
      ).rejects.toThrow("请选择");
      expect(
        existsSync(join(office.HOME, "magpie", "caller-keys.json")),
      ).toBeFalse();
      const list = async (env) =>
        (
          await (await fetch("http://" + env.MAGPIE_ADDR + "/v1/models")).json()
        ).data.map((m) => m.id);
      expect(await list(office)).toEqual(["group/standard"]);
      expect(await a("catalog")).toEqual([
        "demo/sample",
        "demo/second",
        "group/standard",
      ]);
      const { invite } = await a({
        action: "create",
        relay: "ws://" + endpoint + "/ws",
        token,
        models: ["group/standard", "demo/sample"],
        daily: 150000,
        quotas: true,
      });
      expect(invite.startsWith("ML1.")).toBeTrue();
      await b({ action: "join", invite });
      await waitFor(async () => {
        const s = await b("status");
        if (s.notice) throw Error(s.notice);
        return s.bound;
      }, "自动接入未完成");
      expect((await b("catalog")).includes("demo/sample")).toBeTrue();
      const catalog = await b({ action: "catalog", details: true });
      expect(catalog.map((model) => model.id)).toContain("demo/sample");
      expect(catalog.map((m) => m.id)).toEqual([
        "demo/sample",
        "group/standard",
      ]);
      const info = await a("status");
      expect(info.paired).toBeTrue();
      expect(JSON.stringify(info)).not.toContain(token);
      const keys = () =>
        JSON.parse(
          readFileSync(join(office.HOME, "magpie", "caller-keys.json"), "utf8"),
        );
      const providers = () =>
        JSON.parse(
          readFileSync(join(home.HOME, "magpie", "providers.json"), "utf8"),
        ).providers;
      expect(keys()[0].mcp).toEqual(["-"]);
      expect(keys()[0].limit.tokens).toBe(150000);
      const p = providers()[0];
      expect(p.preset).toBe("remote-magpie");
      expect(p.name).toBe("Magpie Link");
      expect(p.id).toMatch(/^link-[a-f0-9]{8}$/);
      expect(p.key === keys()[0].secret).toBeFalse();
      const headers = {
        Authorization: "Bearer " + p.key,
        "Content-Type": "application/json",
      };
      const models = await fetch(p.chat + "/models", { headers });
      expect(models.status).toBe(200);
      expect(
        (await models.json()).data.some((m) => m.id === "demo/sample"),
      ).toBeTrue();
      const response = await fetch(p.chat + "/chat/completions", {
        headers,
        method: "POST",
        body: JSON.stringify({
          model: "demo/sample",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).choices[0].message.content).toBe(
        "reply-hi",
      );
      start(exe, ["serve"], home);
      await waitFor(
        () =>
          fetch("http://" + home.MAGPIE_ADDR + "/v1/models")
            .then((r) => r.ok)
            .catch(() => false),
        "使用端网关未启动",
      );
      const chat = async (model) =>
        fetch("http://" + home.MAGPIE_ADDR + "/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: p.id + "/" + model,
            messages: [{ role: "user", content: "home" }],
          }),
        });
      expect((await list(home)).sort()).toEqual([
        p.id + "/demo/sample",
        p.id + "/group/standard",
      ]);
      const reply = await chat("demo/sample");
      expect(reply.status).toBe(200);
      expect((await reply.json()).choices[0].message.content).toBe(
        "reply-home",
      );
      expect((await chat("group/standard")).status).toBe(200);
      await a({
        action: "policy",
        models: ["demo/second"],
        daily: 250000,
        quotas: false,
      });
      expect(keys()[0].limit.tokens).toBe(250000);
      await waitFor(async () => {
        const s = await b("status");
        if (s.notice) throw Error(s.notice);
        return (
          s.phase === "online" &&
          (await list(home)).includes(p.id + "/demo/second")
        );
      }, "使用端未自动同步新选择");
      expect(await b("catalog")).toEqual(["demo/second"]);
      expect(await list(home)).toEqual([p.id + "/demo/second"]);
      expect((await chat("demo/second")).status).toBe(200);
      expect((await chat("demo/sample")).ok).toBeFalse();
      expect(await list(office)).toEqual(["group/standard"]);
      await a({ action: "policy", models: ["group/standard"] });
      await waitFor(async () => {
        const s = await b("status");
        if (s.notice) throw Error(s.notice);
        return (
          s.phase === "online" &&
          (await list(home)).includes(p.id + "/group/standard")
        );
      }, "未切换为仅共享路由组");
      expect(await list(home)).toEqual([p.id + "/group/standard"]);
      expect(await b("catalog")).toEqual(["group/standard"]);
      expect((await chat("group/standard")).status).toBe(200);
      expect((await chat("demo/sample")).ok).toBeFalse();
      await a({ action: "policy", models: [], shareAll: true, daily: 0 });
      await waitFor(
        async () => (await list(home)).length === 3,
        "明确共享全部模型后目录不全",
      );
      expect((await list(home)).sort()).toEqual(
        ["demo/sample", "demo/second", "group/standard"].map(
          (id) => p.id + "/" + id,
        ),
      );
      await b("refresh");
      await a("pause");
      expect((await a("status")).phase).toBe("paused");
      await a("resume");
      await waitFor(
        async () => (await a("status")).phase === "online",
        "恢复连接超时",
      );
      await a("reset");
      expect(
        !existsSync(join(office.HOME, "magpie", "caller-keys.json")) ||
          !keys()?.length,
      ).toBeTrue();
      await b("reset");
      expect(providers()).toHaveLength(0);
    } finally {
      for (const app of apps) app.stop();
      for (const proc of children.reverse())
        if (proc.exitCode === null) proc.kill();
      gateway.stop(true);
      await Bun.sleep(800);
      rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  },
  220000,
);
