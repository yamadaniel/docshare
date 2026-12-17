// 「自分の文書」と、この端末で作った文書の記録。localStorage に保存し、サーバーには送らない。
import { DOC_ID_RE, SAVED_MAX } from "../shared/constants";

/**
 * 「自分の文書」。リンクから開いた文書を利用者が追加したものと、この端末で作った文書。
 * 最近開いた文書（recent.ts）と違い、開いた数が増えても押し出されない。端末にだけ保存する
 */
export interface SavedDoc {
  docId: string;
  title: string;
  savedAt: number;
}

const KEY = "ds.saved";
/** この端末で作った文書の docId。リンクから開いた文書かどうかの判定に使う */
const CREATED_KEY = "ds.created";

function read<T>(key: string, valid: (v: unknown) => v is T): T[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    // 形式の合わない項目は捨てる
    return Array.isArray(list) ? list.filter(valid).slice(0, SAVED_MAX) : [];
  } catch {
    return [];
  }
}

function write(key: string, list: unknown[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(list.slice(0, SAVED_MAX)));
  } catch {
    // 保存できない環境（プライベートブラウズなど）では何もしない
  }
}

const isSavedDoc = (d: unknown): d is SavedDoc =>
  !!d &&
  typeof (d as SavedDoc).docId === "string" &&
  DOC_ID_RE.test((d as SavedDoc).docId) &&
  typeof (d as SavedDoc).title === "string" &&
  typeof (d as SavedDoc).savedAt === "number";
const isDocId = (d: unknown): d is string => typeof d === "string" && DOC_ID_RE.test(d);

/** 追加した順（新しい順） */
export function loadSaved(): SavedDoc[] {
  return read(KEY, isSavedDoc);
}

export function isSaved(docId: string): boolean {
  return loadSaved().some((d) => d.docId === docId);
}

export function saveDoc(docId: string, title: string): void {
  // 同じ文書は一度除いてから先頭に入れ直す（重複させない）
  const list = loadSaved().filter((d) => d.docId !== docId);
  list.unshift({ docId, title, savedAt: Date.now() });
  write(KEY, list);
}

export function unsaveDoc(docId: string): void {
  write(
    KEY,
    loadSaved().filter((d) => d.docId !== docId),
  );
}

/** 文書名が変わったら一覧の表示も合わせる（並び順は変えない） */
export function updateSavedTitle(docId: string, title: string): void {
  const list = loadSaved();
  const item = list.find((d) => d.docId === docId);
  if (!item || item.title === title) return;
  item.title = title;
  write(KEY, list);
}

/** この端末で作った文書。作った人の「自分の文書」にも入れる */
export function markCreated(docId: string): void {
  write(CREATED_KEY, [docId, ...read(CREATED_KEY, isDocId).filter((d) => d !== docId)]);
  // 文書名はまだないので空にする。文書画面で名前が決まると updateSavedTitle で入る
  saveDoc(docId, "");
}

export function isCreated(docId: string): boolean {
  return read(CREATED_KEY, isDocId).includes(docId);
}
