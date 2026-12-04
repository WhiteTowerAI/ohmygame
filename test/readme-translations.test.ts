import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

// The QQ group is a community entry for Chinese readers only.
const QQ_GROUP = /<a href="https:\/\/qun\.qq\.com\/[^"]*">[\s\S]*?<\/a>/g;
const LANGUAGE_LINKS = new Set([
  "README.md",
  "README.zh-CN.md",
  "README.ja.md",
]);

async function readme(name: string): Promise<string> {
  return readFile(new URL(`../${name}`, import.meta.url), "utf8");
}

function sharedContent(markdown: string): string {
  return markdown.replace(/<!--[\s\S]*?-->/g, "").replace(QQ_GROUP, "");
}

function headingLevels(markdown: string): string[] {
  return (
    sharedContent(markdown)
      .replace(/```[\s\S]*?```/g, "")
      .match(/^#{2,6} /gm) ?? []
  );
}

function links(markdown: string): string[] {
  const text = sharedContent(markdown);
  const targets = [
    ...[...text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!),
    ...[...text.matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1]!),
    ...(text.match(/^https:\/\/github\.com\/user-attachments\/\S+$/gm) ?? []),
  ];
  return targets
    .filter((target) => !target.startsWith("#") && !LANGUAGE_LINKS.has(target))
    .map(sameInEnglish);
}

/**
 * The Chinese README links the website's Chinese pages and shows Chinese
 * screenshots (`-zh` before the extension); each stands for its English one.
 */
function sameInEnglish(target: string): string {
  return target
    .replace(/^https:\/\/ohmygame\.ai(?:\/zh)?(?:\/|$)/, "https://ohmygame.ai/")
    .replace(/^(docs\/assets\/.+)-zh(\.\w+)$/, "$1$2");
}

describe("README translations", () => {
  it("keeps the Chinese and Japanese READMEs aligned with the English source", async () => {
    const [english, chinese, japanese] = await Promise.all([
      readme("README.md"),
      readme("README.zh-CN.md"),
      readme("README.ja.md"),
    ]);
    expect(headingLevels(chinese)).toEqual(headingLevels(english));
    expect(links(chinese)).toEqual(links(english));
    expect(headingLevels(japanese)).toEqual(headingLevels(english));
    expect(links(japanese)).toEqual(links(english));
  });

  it("links each README to the other languages", async () => {
    const [english, chinese, japanese] = await Promise.all([
      readme("README.md"),
      readme("README.zh-CN.md"),
      readme("README.ja.md"),
    ]);
    expect(english).toContain('<a href="README.zh-CN.md">简体中文</a>');
    expect(english).toContain('<a href="README.ja.md">日本語</a>');
    expect(chinese).toContain('<a href="README.md">English</a>');
    expect(chinese).toContain('<a href="README.ja.md">日本語</a>');
    expect(japanese).toContain('<a href="README.md">English</a>');
    expect(japanese).toContain('<a href="README.zh-CN.md">简体中文</a>');
  });
});
