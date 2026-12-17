// 文書の ProseMirror schema。フロントと DocRoom の両方で同じものを使う。
import { Schema } from "prosemirror-model";
import { IMAGE_SRC_RE, isSafeHref } from "./constants";

// DOM 型に依存しない最小限の要素型（Worker 側でも型検査を通すため）
interface El {
  getAttribute(name: string): string | null;
  dataset?: Record<string, string | undefined>;
  style: { fontWeight: string };
}

// フロントと DocRoom で共用する schema。ここにない node/mark は読み込まれない。
export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    task_list: {
      group: "block",
      content: "task_item+",
      parseDOM: [{ tag: "ul[data-task-list]" }],
      toDOM: () => ["ul", { "data-task-list": "", class: "task-list" }, 0],
    },
    task_item: {
      content: "inline*",
      // 貼り付けなどで中身を丸ごと入れ替えても、項目としての形を保つ
      defining: true,
      attrs: { checked: { default: false, validate: "boolean" } },
      parseDOM: [
        {
          tag: "li[data-task-item]",
          // 文字は li の直下ではなく、内側の div（toDOM の task-text）にある
          contentElement: "div",
          getAttrs: (dom) => ({ checked: (dom as unknown as El).getAttribute("data-checked") === "true" }),
        },
      ],
      toDOM: (node) => [
        "li",
        { "data-task-item": "", "data-checked": node.attrs.checked ? "true" : "false", class: "task-item" },
        // チェックボックスの見た目。編集できない部分なのでカーソルは入らない（押したときの処理は commands.ts の handleTaskBoxEvent）
        ["span", { class: "task-box", contenteditable: "false" }],
        ["div", { class: "task-text" }, 0],
      ],
    },
    // 写真。src は「文書 ID/写真 ID」で、このサイトに置いた写真だけを指す（外部の画像は読み込まない）
    image: {
      group: "block",
      // 中身を持たない 1 つの塊として扱う（カーソルは中に入らない）
      atom: true,
      draggable: false,
      attrs: {
        src: {
          validate: (value: unknown) => {
            if (typeof value !== "string" || !IMAGE_SRC_RE.test(value)) throw new RangeError("invalid image src");
          },
        },
        width: { default: 0, validate: "number" },
        height: { default: 0, validate: "number" },
      },
      parseDOM: [
        {
          tag: "img[data-src]",
          getAttrs: (dom) => {
            const el = dom as unknown as El;
            const src = el.getAttribute("data-src");
            // 他のサイトから貼り付けた画像など、このサイトの参照でないものは取り込まない
            if (!src || !IMAGE_SRC_RE.test(src)) return false;
            return { src, width: Number(el.getAttribute("width")) || 0, height: Number(el.getAttribute("height")) || 0 };
          },
        },
      ],
      toDOM: (node) => [
        "img",
        {
          class: "doc-image",
          src: `/api/images/${node.attrs.src}`,
          // 貼り付けで読み直すときは、表示用の src ではなく data-src から参照を取り出す（parseDOM）
          "data-src": node.attrs.src,
          ...(node.attrs.width && node.attrs.height ? { width: node.attrs.width, height: node.attrs.height } : {}),
          alt: "",
          loading: "lazy",
        },
      ],
    },
    text: { group: "inline" },
    hard_break: {
      group: "inline",
      inline: true,
      selectable: false,
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
  },
  marks: {
    strong: {
      parseDOM: [
        { tag: "strong" },
        // font-weight: normal の <b>（Google ドキュメントが本文全体を包むもの）は太字にしない
        { tag: "b", getAttrs: (dom) => (dom as unknown as El).style.fontWeight !== "normal" && null },
        { style: "font-weight", getAttrs: (v) => /^(bold(er)?|[5-9]\d{2,})$/.test(v as string) && null },
      ],
      toDOM: () => ["strong", 0],
    },
    em: {
      parseDOM: [{ tag: "i" }, { tag: "em" }, { style: "font-style=italic" }],
      toDOM: () => ["em", 0],
    },
    link: {
      attrs: {
        href: {
          validate: (value: unknown) => {
            if (!isSafeHref(value)) throw new RangeError("link href must be http, https or mailto");
          },
        },
      },
      // リンクの末尾で入力した文字はリンクに含めない
      inclusive: false,
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (dom) => {
            const href = (dom as unknown as El).getAttribute("href");
            return isSafeHref(href) ? { href } : false;
          },
        },
      ],
      // 外部サイトへ文書の URL を渡さない
      toDOM: (mark) => ["a", { href: mark.attrs.href, rel: "noopener noreferrer nofollow", target: "_blank" }, 0],
    },
    underline: {
      parseDOM: [{ tag: "u" }, { style: "text-decoration", getAttrs: (v) => /underline/.test(v as string) && null }],
      toDOM: () => ["u", 0],
    },
  },
});
