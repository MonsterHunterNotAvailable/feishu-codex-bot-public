import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as lark from "@larksuiteoapi/node-sdk";
import { root, check, friendly } from "../src/config.ts";

async function create() {
  const [name, prefix = "FEISHU"] = process.argv.slice(2);
  check(name && /^[A-Z][A-Z0-9_]*$/.test(prefix), "用法　npm run create-bot -- 助手 [环境变量前缀]");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const out = join(root, prefix + ".registration.env");
  check(!existsSync(out), "已有应用注册文件，请先核对，未创建新应用。");
  const r = await lark.registerApp({
    createOnly: true,
    appPreset: { name, desc: name + " · Codex 助手" },
    addons: {
      scopes: {
        tenant: [
          "im:message",
          "im:chat:readonly",
          "im:message.reactions:write_only",
          "im:resource",
          "cardkit:card:write",
        ],
      },
      events: { items: { tenant: ["im.message.receive_v1"] } },
      callbacks: { items: ["card.action.trigger"] },
    },
    onQRCodeReady: (i) => console.log(`在浏览器里打开并核对申请，${i.expireIn} 秒内有效。\n${i.url}`),
  });
  writeFileSync(out, `${prefix}_APP_ID=${r.client_id}\n${prefix}_APP_SECRET=${r.client_secret}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  console.log("已将应用凭据写入本机 " + prefix + ".registration.env，请在配置目录内合并到 credentials.env。");
}
create().catch((e) => {
  console.error(friendly(e));
  process.exitCode = 1;
});
