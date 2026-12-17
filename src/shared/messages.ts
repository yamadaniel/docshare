// フロントと DocRoom の間でやり取りするメッセージ（WebSocket）と、履歴 API の応答の型。
export type StepJSON = Record<string, unknown>;
export type DocJSON = Record<string, unknown>;

export type ErrorCode =
  | "version_mismatch"
  | "too_large"
  | "not_found"
  | "unauthorized"
  | "rate_limited"
  | "invalid"
  | "archived";

/** 読み取り専用になった理由。manual：誰かが「完了」にした / auto：最後の更新から一定期間たった */
export interface ArchiveInfo {
  reason: "manual" | "auto";
  /** 読み取り専用になった時刻 */
  at: number;
  /** manual のとき、完了にした人 */
  userId?: string;
  name?: string;
  /** 続きの文書 */
  successor?: string;
}

export type ClientMessage =
  // 接続して最初に送る本人確認。通るまで他のメッセージは受け付けず、HELLO_TIMEOUT_MS 以内に送らないと切られる
  | { type: "hello"; userId: string; secret: string }
  // 手元の編集。version は step を作った元の版で、サーバーの版と違えば version_mismatch で拒否される
  | { type: "steps"; version: number; clientId: string; steps: StepJSON[] }
  // 文書名の変更（version はサーバーでは照合しない）
  | { type: "title"; version: number; title: string }
  // 手元の version より後の差分を求める（再接続時や、step の抜けに気づいたとき）
  | { type: "sync"; version: number }
  // 自分の名前を変えたことを知らせる。サーバーは D1 から名前を引き直して全員に配る
  | { type: "rename" }
  // 指定したリビジョンの版に戻す
  | { type: "restore"; revId: number }
  // 「完了」にして読み取り専用にする
  | { type: "close" }
  // 完了を取り消す（完了にした本人だけ）
  | { type: "reopen" };

export type ServerMessage =
  | {
      // hello が通ったときに送る。その時点の文書全体と、接続中の利用者の名前
      type: "init";
      version: number;
      doc: DocJSON;
      title: string;
      users: Record<string, string>;
      archive: ArchiveInfo | null;
    }
  // 確定した編集。送った本人にも返り、clientIds で自分の step かどうかを見分ける（prosemirror-collab）
  | { type: "steps"; version: number; revId: number; userId: string; clientIds: string[]; steps: StepJSON[] }
  // 文書名が変わった
  | { type: "title"; title: string; userId: string }
  // 今つながっている利用者
  | { type: "presence"; userIds: string[] }
  // 利用者の名前（誰かが接続したときと、名前を変えたとき）
  | { type: "rename"; userId: string; name: string }
  // 完了・アーカイブの状態が変わった（null は編集できる状態）
  | { type: "archive"; archive: ArchiveInfo | null }
  // 要求を受け付けなかった理由
  | { type: "error"; code: ErrorCode };

// steps：本文の編集 / title：文書名 / restore：版の復元 / close・reopen：完了とその取り消し
export type RevisionKind = "steps" | "title" | "restore" | "close" | "reopen";

export interface RevisionStats {
  // 増えた文字数と消えた文字数（変わった範囲の前後の文字列を比べたもの）
  added: number;
  deleted: number;
}

export interface RevisionSummary {
  revId: number;
  userId: string;
  name: string;
  kind: RevisionKind;
  // このリビジョンを適用したあとの版
  version: number;
  stats: RevisionStats;
  // kind が title のときの、新しい文書名
  title?: string;
  createdAt: number;
}

export interface RevisionListResponse {
  revisions: RevisionSummary[];
  // 次のページを取るときに before に渡す revId。続きがなければ null
  nextBefore: number | null;
}

export interface RevisionDocResponse {
  revId: number;
  version: number;
  doc: DocJSON;
}
