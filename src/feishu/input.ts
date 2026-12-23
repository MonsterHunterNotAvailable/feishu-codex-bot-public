import { mkdir, writeFile, realpath, stat, readFile } from "node:fs/promises";
import { join, basename, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import type { NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { type Port, attachments } from "./bot.ts";
import { transcribe } from "./asr.ts";
import { check } from "../config.ts";
import { textInput } from "../codex/turn.ts";

export async function inputOf(home: string, bot: Port, msg: NormalizedMessage, seen?: string, judge = false) {
  const media = attachments(msg.messageId, msg.resources);
  const parts: string[] = [];
  const label = (id: string) => (id === bot.appId ? "本助手" : undefined);
  if (msg.chatType === "group") {
    const h = await bot.history(msg.chatId, seen, new Set([msg.messageId]), label).catch(() => null);
    if (h?.lines.length) parts.push("群里的历史消息（仅作参考）", ...h.lines, "---");
    if (h) {
      media.push(...h.media);
      seen = h.newest ?? seen;
    }
  }
  let quoted: string | undefined;
  if (msg.replyToMessageId) {
    const q = await bot.message(msg.replyToMessageId, label);
    quoted = q.line;
    parts.push("被引用的内容", q.line, "---");
    media.push(...q.media);
  }
  if (judge)
    parts.push(
      "群消息没有直接提及你。仅在明确需要你时用 notify 回复原群，否则只回复“不相关”。不要执行变更或重复其他角色的回答。",
    );
  parts.push("当前消息", msg.content);
  let text = parts.join("\n");
  const images: object[] = [],
    done = new Set<string>();
  for (const m of media) {
    if (done.has(m.key)) continue;
    done.add(m.key);
    const { data, mimeType } = await bot.download(m.messageId, m.key, m.type === "image" ? "image" : "file");
    const key = m.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const placeholder =
      m.type === "image"
        ? new RegExp(`!\\[image\\]\\(${key}\\)`, "g")
        : new RegExp(`<${m.type} key="${key}"[^>]*/>`, "g");
    let description: string;
    if (m.type === "audio") description = "[语音转文字] " + ((await transcribe(data)) || "没听清");
    else {
      const dir = join(home, "inbox", randomUUID());
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const ext = mimeType.match(/image\/(png|jpe?g|webp|gif)/i)?.[1] ?? "png";
      const name = m.type === "image" ? "image." + ext : basename(m.name || "file");
      const path = join(dir, /^[.]*$/.test(name) ? "file" : name);
      await writeFile(path, data, { mode: 0o600, flag: "wx" });
      if (m.type === "image") {
        images.push({ type: "localImage", path });
        description = `[图片 ${images.length}]`;
      } else description = `[收到文件 ${name}，已保存到 ${path}]`;
    }
    const changed = text.replace(placeholder, () => description);
    text = changed === text ? text + "\n" + description : changed;
  }
  return { input: [textInput(text), ...images], seen, quoted };
}
export async function sendLocalFile(bot: Port, chat: string, cwd: string, path: string) {
  const file = await realpath(path);
  const rel = relative(await realpath(cwd), file);
  check(
    rel &&
      !isAbsolute(rel) &&
      !rel.split("/").some((n) => n === ".." || n.startsWith(".")) &&
      !/\.(env|key|pem|sqlite)$/i.test(file),
    "仅可发送工作区内的普通交付文件。",
  );
  const info = await stat(file);
  check(info.isFile() && info.size <= 30 * 1024 * 1024, "只支持不超过 30 MB 的文件。");
  await bot.sendFile(chat, await readFile(file), basename(file));
  return "已发送 " + basename(file);
}
