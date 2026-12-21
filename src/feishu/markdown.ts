// 飞书卡片 2.0 的 Markdown 每层列表需要四个空格。每次从完整快照转换，
// 即使流式分块截断了列表标记或代码围栏，也不修改原文。
export function cardMarkdown(text: string) {
  const levels: number[] = [];
  let fence: string | null = null;
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (fence) {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim())
          fence = null;
        return line;
      }
      if (marker) {
        fence = marker[1];
        if (/^\S/.test(line)) levels.length = 0;
        return line;
      }
      const item = line.match(/^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/);
      if (!item || /^\s*(?:([-*])\s*)(?:\1\s*){2,}$/.test(line)) {
        if (/^\S/.test(line)) levels.length = 0;
        return line;
      }
      const indent = item[1].replace(/\t/g, "    ").length;
      if (!levels.length && indent >= 4) return line; // 独立缩进代码块
      while (levels.length && indent < levels.at(-1)!) levels.pop();
      if (levels.at(-1)! !== indent) levels.push(indent);
      const prefix = /^\d/.test(item[2]) ? item[2].replace(/\)$/, ".") : "-";
      const content = item[4].replace(/^\[([ xX])\]\s+/, (_, check) => (check === " " ? "☐ " : "☑ "));
      const start = item[4].match(/^(`{3,}|~{3,})/);
      if (start) fence = start[1];
      return "    ".repeat(levels.length - 1) + prefix + " " + content;
    })
    .join("\n");
}

// 只清理开场白。等开头的几个字收齐，避免流式输出先闪出“在的”。
const greetings = ["在的", "我在的", "我在", "在呢", "在看", "好的", "收到"];
const opening = new RegExp(
  "^[ \\t]{0,3}(?:" + greetings.join("|") + ")(?:[，,。.!！~～\\r\\n]+[ \\t\\r\\n]*|$)",
);
export function answerText(text: string, literal = false, partial = false) {
  if (literal) return text;
  let result = text;
  while (opening.test(result)) result = result.replace(opening, "");
  if (partial && greetings.some((g) => g.startsWith(result.trim()))) return "";
  return result;
}
