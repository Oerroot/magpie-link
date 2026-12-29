import { test, expect } from "bun:test";
import { startPageService } from "../lib/page-service.mjs";
import { readFileSync } from "node:fs";

test("Magpie 仅允许脚本，插件内的操作不能依赖浏览器提交表单", async () => {
  const submits = [];
  const buttons = new Set();
  const page = new HTMLRewriter()
    .on("form button, template button, #moveRow button, #move", {
      element(button) {
        const id = button.getAttribute("id");
        if (id) buttons.add(id);
        if (button.getAttribute("type") !== "button") submits.push(id);
      },
    })
    .transform(new Response(readFileSync("ui/index.html")));
  await page.text();
  expect(submits).toEqual([]);
  for (const id of ["savePolicy", "apply", "generate", "connect", "manual", "move", "applyMove"])
    expect(buttons.has(id)).toBeTrue();
});

test("页面只接受本机请求与页面专用令牌", async () => {
  const page = startPageService({
    port: 0,
    link: { call: async (data) => ({ action: data.action }) },
  });
  try {
    const url = "http://127.0.0.1:" + page.port;
    const index = await fetch(url);
    expect(await index.text()).toContain(page.token);
    expect(index.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect((await fetch(url + "/api/status")).status).toBe(401);
    const headers = { "x-magpie-link-token": page.token };
    const status = await fetch(url + "/api/status", { headers });
    expect(await status.json()).toEqual({ action: "status" });
    const action = async (type) =>
      fetch(url + "/api/device", {
        method: "POST",
        headers: { ...headers, "content-type": type, origin: "null" },
        body: JSON.stringify({ action: "catalog" }),
      });
    expect((await action("application/json-invalid")).status).toBe(415);
    const allowed = await action("application/json; charset=utf-8");
    expect(allowed.headers.get("access-control-allow-origin")).toBe("null");
    expect(await allowed.json()).toEqual({ action: "catalog" });
    const cross = await fetch(url + "/api/status", {
      headers: { ...headers, origin: "https://invalid.example" },
    });
    expect(cross.status).toBe(403);
    expect(
      (await fetch(url, { headers: { origin: "null" } })).headers.get(
        "access-control-allow-origin",
      ),
    ).toBeNull();
    expect(
      (
        await fetch(url + "/api/device", {
          method: "POST",
          body: "{}",
          headers,
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await fetch(url + "/api/device", {
          method: "POST",
          body: "{",
          headers: { ...headers, "content-type": "application/json" },
        })
      ).status,
    ).toBe(400);
    expect(
      (await fetch(url + "/api/reference", { method: "POST", headers })).status,
    ).toBe(404);
  } finally {
    page.stop();
  }
});

test("独立的插件标识，桌面跳转端口与清单相符", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  expect(pkg.name).toBe("oerroot-magpie-link");
  expect(readFileSync("page/boot.js", "utf8")).toContain(
    "DEFAULT_PORT = " + pkg.magpie.page.service.port,
  );
  expect(pkg.files).toContain("bin/link-client.exe");
});
