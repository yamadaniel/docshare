// 文書ごとに 1 つの Durable Object。編集（step）を確定して SQLite に保存し、WebSocket で接続中の全員に配る。
// 履歴・スナップショット・写真の枠・完了とアーカイブ・接続数の制限もここで扱う。
import { DurableObject } from "cloudflare:workers";
import { Node, Slice } from "prosemirror-model";
import { AttrStep, DocAttrStep, ReplaceStep, Step } from "prosemirror-transform";
import { schema } from "../../shared/schema";
import {
  ARCHIVE_AFTER_MS,
  HELLO_TIMEOUT_MS,
  MAX_DOC_BYTES,
  MAX_IMAGES_PER_DOC,
  MAX_SOCKETS_PER_DOC,
  MAX_SOCKETS_PER_IP,
  isSafeHref,
  MAX_WS_MESSAGE_BYTES,
  SECRET_RE,
  SNAPSHOT_INTERVAL,
  USER_ID_RE,
  WS_MESSAGES_PER_SECOND,
  generateDocId,
  sanitizeTitle,
} from "../../shared/constants";
import type {
  ArchiveInfo,
  ClientMessage,
  ErrorCode,
  RevisionDocResponse,
  RevisionKind,
  RevisionListResponse,
  RevisionStats,
  ServerMessage,
  StepJSON,
} from "../../shared/messages";
import type { Env } from "../env";
import { describeDoc, renderDocHtml } from "../render";
import { getUserName, resolveNames, verifyUser } from "../users";

interface Attachment {
  userId: string | null;
  name: string;
  /** 接続元 IP と接続時刻。この変更より前からの接続には無い */
  ip?: string;
  connectedAt?: number;
}

interface Loaded {
  doc: Node;
  version: number;
  title: string;
  /** 最後に本文・文書名を変えた（または完了を取り消した）時刻 */
  lastEditAt: number;
  /** 「完了」にした人と時刻。未完了なら null */
  closedBy: string | null;
  closedAt: number | null;
  /** 続きの文書 */
  successor: string | null;
}

/** 本文を変えるリビジョンの種類（文書の再構成に使う） */
const DOC_KINDS = "kind IN ('steps', 'restore')";

const encoder = new TextEncoder();
const childrenOf = (doc: Node): Node[] => {
  const out: Node[] = [];
  doc.forEach((child) => out.push(child));
  return out;
};
// UTF-8 では 1 文字が最大 3 バイト。それでも上限に収まる短い文字列はエンコードを省き、length で済ませる
const byteLength = (s: string): number => (s.length * 3 <= MAX_WS_MESSAGE_BYTES ? s.length : encoder.encode(s).length);
const json = (data: unknown, status = 200): Response => Response.json(data, { status });

/** 前後の共通部分を除いた文字数の差 */
function textDiff(before: string, after: string): RevisionStats {
  let start = 0;
  const max = Math.min(before.length, after.length);
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  // 後ろからの共通部分。前からの共通部分と重ならない範囲で数える
  let end = 0;
  while (
    end < max - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  ) {
    end++;
  }
  return { added: after.length - start - end, deleted: before.length - start - end };
}

export class DocRoom extends DurableObject<Env> {
  /** undefined: 未ロード / null: 文書が存在しない */
  private loaded: Loaded | null | undefined;
  private readonly sql: SqlStorage;
  private readonly rate = new WeakMap<WebSocket, { at: number; count: number }>();
  /** アーカイブ時の整理の途中。重ねて走らせない */
  private compacting: Promise<void> | null = null;
  /** 続きの文書を作っている途中。同時に押されても 1 つだけ作る */
  private continuing: Promise<string | null> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // ping/pong は DO を起こさずに応答する
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---- 状態の読み込み ----

  /** meta が未登録なら null。存在確認のために何も書き込まない */
  private load(): Loaded | null {
    if (this.loaded !== undefined) return this.loaded;
    let rows: { key: string; value: string }[];
    try {
      rows = this.sql.exec<{ key: string; value: string }>("SELECT key, value FROM meta").toArray();
    } catch {
      // meta テーブルがまだ無い：作られていない文書として扱う
      rows = [];
    }
    if (!rows.length) return (this.loaded = null);
    const meta = new Map(rows.map((r) => [r.key, r.value]));
    const { doc, version } = this.docAt(Number.MAX_SAFE_INTEGER);
    // 最後の更新時刻は、完了（close）以外のリビジョンのうち最も新しいもの。完了の記録は編集に数えない
    const last = this.sql
      .exec<{ at: number | null }>("SELECT MAX(created_at) AS at FROM revisions WHERE kind != 'close'")
      .one().at;
    return (this.loaded = {
      doc,
      version,
      title: meta.get("title") ?? "",
      // 整理（アーカイブ時に履歴を消す）のあとは meta の last_edit_at が最後の更新時刻
      lastEditAt: last ?? Number(meta.get("last_edit_at") ?? meta.get("created_at") ?? Date.now()),
      closedBy: meta.get("closed_by") ?? null,
      closedAt: meta.has("closed_at") ? Number(meta.get("closed_at")) : null,
      successor: meta.get("successor") ?? null,
    });
  }

  /** 直近スナップショット ＋ 以降の revisions を再生して、指定 version 時点の文書を得る */
  private docAt(maxVersion: number): { doc: Node; version: number } {
    const snap = this.sql
      .exec<{ version: number; doc_json: string }>(
        "SELECT version, doc_json FROM snapshots WHERE version <= ? ORDER BY version DESC LIMIT 1",
        maxVersion,
      )
      .one();
    let doc = Node.fromJSON(schema, JSON.parse(snap.doc_json));
    let version = snap.version;
    // スナップショット以降の、本文を変えたリビジョンだけを古い順に再生する（文書名や完了の記録は本文を変えない）
    const cursor = this.sql.exec<{ to_version: number; steps_json: string }>(
      `SELECT to_version, steps_json FROM revisions WHERE ${DOC_KINDS} AND from_version >= ? AND to_version <= ? ORDER BY rev_id`,
      snap.version,
      maxVersion,
    );
    for (const row of cursor) {
      for (const stepJson of JSON.parse(row.steps_json) as StepJSON[]) {
        const result = Step.fromJSON(schema, stepJson).apply(doc);
        if (!result.doc) throw new Error(`revision replay failed: ${result.failed}`);
        doc = result.doc;
      }
      version = row.to_version;
    }
    return { doc, version };
  }

  private create(doc: Node = schema.node("doc", null, [schema.node("paragraph")]), title = ""): void {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      // テーブルの作成と初期データを 1 つのトランザクションで書き、作りかけの文書を残さない
      this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS revisions (
          rev_id INTEGER PRIMARY KEY,
          user_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          from_version INTEGER NOT NULL,
          to_version INTEGER NOT NULL,
          steps_json TEXT NOT NULL,
          stats_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`,
      );
      this.sql.exec(
        "CREATE TABLE IF NOT EXISTS snapshots (version INTEGER PRIMARY KEY, doc_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
      );
      this.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('title', ?), ('created_at', ?), ('version', '0')",
        title,
        String(now),
      );
      this.sql.exec(
        "INSERT INTO snapshots (version, doc_json, created_at) VALUES (0, ?, ?)",
        JSON.stringify(doc.toJSON()),
        now,
      );
    });
    this.loaded = { doc, version: 0, title, lastEditAt: now, closedBy: null, closedAt: null, successor: null };
  }

  // ---- HTTP ----

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/ws") {
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!this.admit(ip)) return json({ error: "too_many_connections" }, 429);
      const pair = new WebSocketPair();
      const server = pair[1];
      // Hibernation API で受け付ける。DO が休止しても接続は保たれ、メッセージが来たら起こされる
      this.ctx.acceptWebSocket(server);
      // hello で認証するまで userId は null。休止をまたいで残るよう、接続ごとの情報は attachment に置く
      server.serializeAttachment({ userId: null, name: "", ip, connectedAt: Date.now() } satisfies Attachment);
      if (!this.load()) {
        // 接続は受け付けてから、文書が無いことを伝えて閉じる（クライアントに理由を届けるため）
        this.send(server, { type: "error", code: "not_found" });
        server.close(4404, "not_found");
      } else {
        // hello が来ないまま残る接続を閉じるため、猶予の期限にアラームを掛ける
        await this.scheduleAlarm(Date.now() + HELLO_TIMEOUT_MS);
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (path === "/init" && request.method === "POST") {
      // 同じ ID の文書がすでにある。呼び出し側は別の ID で作り直す
      if (this.load()) return json({ error: "exists" }, 409);
      // 続きの文書を作るときは、元の文書の本文と文書名を受け取る（DocRoom 同士の呼び出しだけ）
      const body = (await request.json().catch(() => null)) as { doc?: unknown; title?: unknown } | null;
      if (body?.doc) {
        let doc: Node;
        try {
          doc = Node.fromJSON(schema, body.doc);
          doc.check();
        } catch {
          return json({ error: "invalid" }, 400);
        }
        if (this.tooLarge(doc)) return json({ error: "too_large" }, 413);
        this.create(doc, sanitizeTitle(body.title) ?? "");
      } else {
        this.create();
      }
      // 自動アーカイブの期限にアラームを掛ける
      await this.scheduleAlarm(null);
      return json({ ok: true });
    }

    const state = this.load();
    if (!state) return json({ error: "not_found" }, 404);
    // 期限切れで読み取り専用になっていれば、応答の前に整理を済ませる
    await this.settle(state);

    // サーバー側で描画した本文（/d/{docId} の HTML に埋め込む）
    if (path === "/render" && request.method === "GET") {
      return json({ title: state.title, html: renderDocHtml(state.doc), description: describeDoc(state.doc) });
    }

    // 写真を 1 枚置く枠を確保する。読み取り専用の文書や上限に達した文書には置かせない
    if (path === "/images/reserve" && request.method === "POST") {
      if (this.archive(state)) return json({ error: "archived" }, 409);
      const count = Number(
        this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'image_count'").toArray()[0]?.value ?? 0,
      );
      if (count >= MAX_IMAGES_PER_DOC) return json({ error: "too_many_images" }, 409);
      // 写真の保存先のキーは「文書 ID/写真 ID」。整理のときに自分の写真を探せるよう文書 ID を覚えておく。
      // images_pending：アーカイブ時に、使っていない写真を探して消す必要がある
      const docId = url.searchParams.get("docId") ?? "";
      this.sql.exec(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('image_count', ?), ('doc_id', ?), ('images_pending', '1')",
        String(count + 1),
        docId,
      );
      return json({ ok: true });
    }

    if (path === "/continue" && request.method === "POST") {
      if (!this.archive(state)) return json({ error: "not_archived" }, 409);
      // 元の文書へのリンクを作るため、Worker がオリジンとこの文書の docId を渡す
      const origin = url.searchParams.get("origin") ?? "";
      const selfId = url.searchParams.get("docId") ?? "";
      this.continuing ??= this.createSuccessor(state, origin, selfId).finally(() => (this.continuing = null));
      const docId = await this.continuing;
      return docId ? json({ docId }) : json({ error: "internal" }, 500);
    }

    if (path === "/revisions" && request.method === "GET") {
      // before より前の rev_id を新しい順に返す。未指定なら最新から
      const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
      // 1〜100 件に収める。不正な値なら 50 件
      const limit = Math.max(1, Math.min(100, Math.floor(Number(url.searchParams.get("limit")) || 50)));
      return json(await this.listRevisions(before, limit));
    }

    const m = /^\/revisions\/(\d+)$/.exec(path);
    if (m && request.method === "GET") {
      const row = this.sql
        .exec<{ to_version: number }>("SELECT to_version FROM revisions WHERE rev_id = ?", Number(m[1]))
        .toArray()[0];
      if (!row) return json({ error: "not_found" }, 404);
      // そのリビジョンを適用した直後の本文を組み立て直して返す
      const { doc, version } = this.docAt(row.to_version);
      return json({ revId: Number(m[1]), version, doc: doc.toJSON() } satisfies RevisionDocResponse);
    }

    return json({ error: "not_found" }, 404);
  }

  private async listRevisions(before: number, limit: number): Promise<RevisionListResponse> {
    const rows = this.sql
      .exec<{
        rev_id: number;
        user_id: string;
        kind: RevisionKind;
        to_version: number;
        title_json: string | null;
        stats_json: string;
        created_at: number;
      }>(
        `SELECT rev_id, user_id, kind, to_version, stats_json, created_at,
                CASE WHEN kind = 'title' THEN steps_json END AS title_json
         FROM revisions WHERE rev_id < ? ORDER BY rev_id DESC LIMIT ?`,
        before,
        // 次のページがあるか確かめるため、1 件多く取る
        limit + 1,
      )
      .toArray();
    const page = rows.slice(0, limit);
    // 表示名は履歴に保存せず、D1 の今の名前を引く（名前を変えると過去の履歴の表示も変わる）
    const names = await resolveNames(
      this.env.DB,
      page.map((r) => r.user_id),
    );
    return {
      revisions: page.map((r) => ({
        revId: r.rev_id,
        userId: r.user_id,
        name: names[r.user_id] ?? "",
        kind: r.kind,
        version: r.to_version,
        stats: JSON.parse(r.stats_json) as RevisionStats,
        ...(r.title_json ? { title: (JSON.parse(r.title_json) as { title: string }).title } : {}),
        createdAt: r.created_at,
      })),
      nextBefore: rows.length > limit ? page[page.length - 1].rev_id : null,
    };
  }

  // ---- WebSocket（Hibernation API）----

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    try {
      await this.handleMessage(ws, raw);
    } catch (err) {
      // D1 の一時的な失敗などで応答できない：接続を閉じてクライアントに再接続させる
      console.error("webSocketMessage failed", err);
      // メモリ上の状態が保存内容とずれている可能性があるので、次の処理で読み直す
      this.loaded = undefined;
      try {
        ws.close(1011, "internal_error");
      } catch {
        // すでに閉じている
      }
    }
  }

  private async handleMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (!this.allow(ws)) return this.error(ws, "rate_limited");
    if (typeof raw !== "string") return this.error(ws, "invalid");
    if (byteLength(raw) > MAX_WS_MESSAGE_BYTES) return this.error(ws, "too_large");
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      return this.error(ws, "invalid");
    }
    if (!msg || typeof msg !== "object") return this.error(ws, "invalid");

    // hello だけは認証前に受け付ける。ほかのメッセージは hello 済みの接続に限る
    if (msg.type === "hello") return this.onHello(ws, msg);

    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att?.userId) return this.error(ws, "unauthorized");
    const state = this.load();
    if (!state) return this.error(ws, "not_found");
    // 期限切れで読み取り専用になっていれば、処理の前に整理する（このあとの archive の判定で編集を拒む）
    await this.settle(state);

    switch (msg.type) {
      case "steps":
        return this.onSteps(ws, att.userId, state, msg);
      case "title":
        return this.onTitle(ws, att.userId, state, msg.title);
      case "sync":
        return this.onSync(ws, state, msg.version);
      case "rename":
        return this.onRename(att.userId);
      case "restore":
        return this.onRestore(ws, att.userId, state, msg.revId);
      case "close":
        return this.onClose(ws, att.userId, state);
      case "reopen":
        return this.onReopen(ws, att.userId, state);
      default:
        return this.error(ws, "invalid");
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      // 相手から閉じられたら、こちらからも閉じて終える。1005・1006 は送れないコードなので 1000 にする
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // すでに閉じている
    }
    this.broadcastPresence(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.broadcastPresence(ws);
  }

  private async onHello(ws: WebSocket, msg: { userId: string; secret: string }): Promise<void> {
    const valid =
      typeof msg.userId === "string" &&
      typeof msg.secret === "string" &&
      USER_ID_RE.test(msg.userId) &&
      SECRET_RE.test(msg.secret);
    const name = valid ? await verifyUser(this.env.DB, msg.userId, msg.secret) : null;
    if (name === null) {
      this.error(ws, "unauthorized");
      ws.close(4401, "unauthorized");
      return;
    }
    const state = this.load();
    if (!state) return this.error(ws, "not_found");
    await this.settle(state);

    const prev = ws.deserializeAttachment() as Attachment | null;
    // 接続元 IP と接続時刻は残したまま、認証済みにする
    ws.serializeAttachment({ ...prev, userId: msg.userId, name } satisfies Attachment);
    // 接続中の利用者の名前一覧（自分も含む）
    const users: Record<string, string> = {};
    for (const { att } of this.sessions()) users[att.userId!] = att.name;
    this.send(ws, {
      type: "init",
      version: state.version,
      doc: state.doc.toJSON(),
      title: state.title,
      users,
      archive: await this.archiveInfo(state),
    });
    // ほかの人に、この利用者の今の名前を知らせる
    this.broadcast({ type: "rename", userId: msg.userId, name }, ws);
    this.broadcastPresence();
  }

  private onSteps(
    ws: WebSocket,
    userId: string,
    state: Loaded,
    msg: { version: number; clientId: string; steps: StepJSON[] },
  ): void {
    if (
      !Number.isInteger(msg.version) ||
      typeof msg.clientId !== "string" ||
      msg.clientId.length > 64 ||
      !Array.isArray(msg.steps) ||
      msg.steps.length === 0
    ) {
      return this.error(ws, "invalid");
    }
    if (this.archive(state)) return this.error(ws, "archived");
    // 最新の version に対する step だけを受け付ける（prosemirror-collab の方式）
    if (msg.version !== state.version) return this.error(ws, "version_mismatch");

    let doc = state.doc;
    const steps: Step[] = [];
    const stats: RevisionStats = { added: 0, deleted: 0 };
    try {
      for (const stepJson of msg.steps) {
        const step = Step.fromJSON(schema, stepJson);
        if (!this.attrsDeclared(step, doc)) throw new Error("undeclared attr");
        const result = step.apply(doc);
        if (!result.doc) throw new Error(result.failed ?? "apply failed");
        // step が置き換えた範囲ごとに、前後の文字数の差を数えて履歴の統計にする
        const before = doc;
        const after = result.doc;
        step.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
          const d = textDiff(before.textBetween(oldStart, oldEnd, "\n"), after.textBetween(newStart, newEnd, "\n"));
          stats.added += d.added;
          stats.deleted += d.deleted;
        });
        doc = after;
        steps.push(step);
      }
      doc.check();
    } catch {
      return this.error(ws, "invalid");
    }
    if (this.tooLarge(doc)) return this.error(ws, "too_large");
    this.commit(state, "steps", userId, msg.clientId, steps, doc, stats);
  }

  private onTitle(ws: WebSocket, userId: string, state: Loaded, rawTitle: unknown): void {
    const title = sanitizeTitle(rawTitle);
    // 文字列だが長すぎる場合と、型が違う場合とでエラーを分ける
    if (title === null) return this.error(ws, typeof rawTitle === "string" ? "too_large" : "invalid");
    if (title === state.title) return;
    if (this.archive(state)) return this.error(ws, "archived");
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE meta SET value = ? WHERE key = 'title'", title);
      this.sql.exec(
        `INSERT INTO revisions (user_id, client_id, kind, from_version, to_version, steps_json, stats_json, created_at)
         VALUES (?, '', 'title', ?, ?, ?, ?, ?)`,
        userId,
        state.version,
        state.version,
        // 文書名の変更は steps_json に新しい名前を入れる。本文は変わらないので version は進めない
        JSON.stringify({ title }),
        JSON.stringify({ added: 0, deleted: 0 } satisfies RevisionStats),
        now,
      );
    });
    state.title = title;
    state.lastEditAt = now;
    this.broadcast({ type: "title", title, userId });
  }

  /** 再接続したクライアントへ、手元の version 以降の差分を送る */
  private onSync(ws: WebSocket, state: Loaded, version: unknown): void {
    if (typeof version !== "number" || !Number.isInteger(version) || version < 0 || version > state.version) {
      return this.error(ws, "invalid");
    }
    const cursor = this.sql.exec<{
      rev_id: number;
      user_id: string;
      client_id: string;
      from_version: number;
      to_version: number;
      steps_json: string;
    }>(
      `SELECT rev_id, user_id, client_id, from_version, to_version, steps_json FROM revisions WHERE ${DOC_KINDS} AND to_version > ? ORDER BY rev_id`,
      version,
    );
    // リビジョンを古い順に送る。from_version が直前の to_version と続いていることを確かめる
    let expected = version;
    for (const row of cursor) {
      // リビジョンの途中からは再開できない
      if (row.from_version !== expected) return this.error(ws, "invalid");
      const steps = JSON.parse(row.steps_json) as StepJSON[];
      this.send(ws, {
        type: "steps",
        version: row.to_version,
        revId: row.rev_id,
        userId: row.user_id,
        clientIds: steps.map(() => row.client_id),
        steps,
      });
      expected = row.to_version;
    }
  }

  private async onRename(userId: string): Promise<void> {
    const name = await getUserName(this.env.DB, userId);
    if (name === null) return;
    // 同じ利用者の接続（別タブなど）すべての表示名を更新する
    for (const { ws, att } of this.sessions()) {
      if (att.userId === userId) ws.serializeAttachment({ ...att, userId, name } satisfies Attachment);
    }
    this.broadcast({ type: "rename", userId, name });
  }

  /** 過去版の文書で現在の文書全体を置換する step を、新しいリビジョンとして追加する */
  private onRestore(ws: WebSocket, userId: string, state: Loaded, revId: unknown): void {
    if (typeof revId !== "number" || !Number.isInteger(revId)) return this.error(ws, "invalid");
    if (this.archive(state)) return this.error(ws, "archived");
    const row = this.sql
      .exec<{ to_version: number }>("SELECT to_version FROM revisions WHERE rev_id = ?", revId)
      .toArray()[0];
    if (!row) return this.error(ws, "invalid");
    const target = this.docAt(row.to_version).doc;
    if (target.eq(state.doc)) return;
    // 本文全体を過去版で置き換える 1 つの step にする。差分を逆にたどらないので、間の版に左右されない
    const step = new ReplaceStep(0, state.doc.content.size, new Slice(target.content, 0, 0));
    const result = step.apply(state.doc);
    if (!result.doc) return this.error(ws, "invalid");
    const size = state.doc.content.size;
    const stats = textDiff(
      state.doc.textBetween(0, size, "\n"),
      result.doc.textBetween(0, result.doc.content.size, "\n"),
    );
    // サーバーが作った step なので、clientId は "server"（どのクライアントの未送信 step とも一致しない）
    this.commit(state, "restore", userId, "server", [step], result.doc, stats);
  }

  /** リビジョンを保存し、version を進めて全員に配信する */
  private commit(
    state: Loaded,
    kind: RevisionKind,
    userId: string,
    clientId: string,
    steps: Step[],
    doc: Node,
    stats: RevisionStats,
  ): void {
    const from = state.version;
    const to = from + steps.length;
    const stepsJson = steps.map((s) => s.toJSON() as StepJSON);
    const now = Date.now();
    let revId = 0;
    this.ctx.storage.transactionSync(() => {
      revId = this.sql
        .exec<{ rev_id: number }>(
          `INSERT INTO revisions (user_id, client_id, kind, from_version, to_version, steps_json, stats_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING rev_id`,
          userId,
          clientId,
          kind,
          from,
          to,
          JSON.stringify(stepsJson),
          JSON.stringify(stats),
          now,
        )
        .one().rev_id;
      this.sql.exec("UPDATE meta SET value = ? WHERE key = 'version'", String(to));
      // SNAPSHOT_INTERVAL の倍数をまたいだらスナップショットを取り、組み立て直しで再生する step の数を抑える
      if (Math.floor(to / SNAPSHOT_INTERVAL) > Math.floor(from / SNAPSHOT_INTERVAL)) {
        this.sql.exec(
          "INSERT OR REPLACE INTO snapshots (version, doc_json, created_at) VALUES (?, ?, ?)",
          to,
          JSON.stringify(doc.toJSON()),
          now,
        );
      }
    });
    state.doc = doc;
    state.version = to;
    state.lastEditAt = now;
    // 送った本人にも配る。クライアントは clientIds を見て、自分の step が確定したと判断する
    this.broadcast({
      type: "steps",
      version: to,
      revId,
      userId,
      clientIds: stepsJson.map(() => clientId),
      steps: stepsJson,
    });
  }

  // ---- 完了・アーカイブ ----

  private archiveAfter(): number {
    return Number(this.env.ARCHIVE_AFTER_MS) || ARCHIVE_AFTER_MS;
  }

  /** 読み取り専用なら理由と時刻（名前は含まない）。編集できるなら null */
  private archive(state: Loaded): Omit<ArchiveInfo, "name"> | null {
    const successor = state.successor ?? undefined;
    if (state.closedBy !== null) {
      return { reason: "manual", at: state.closedAt ?? state.lastEditAt, userId: state.closedBy, successor };
    }
    // 完了にしていなくても、最後の更新から期限を過ぎたら読み取り専用
    const expires = state.lastEditAt + this.archiveAfter();
    return Date.now() >= expires ? { reason: "auto", at: expires, successor } : null;
  }

  /** クライアントに送るアーカイブ情報（完了にした人の名前つき） */
  private async archiveInfo(state: Loaded): Promise<ArchiveInfo | null> {
    const info = this.archive(state);
    // 自動アーカイブには完了にした人がいないので、名前を引かない
    if (!info?.userId) return info;
    return { ...info, name: (await getUserName(this.env.DB, info.userId)) ?? "" };
  }

  private async broadcastArchive(state: Loaded): Promise<void> {
    this.broadcast({ type: "archive", archive: await this.archiveInfo(state) });
  }

  /**
   * アーカイブされた文書を整理する。最新版を確定版として 1 つのスナップショットに残し、
   * 編集の差分（履歴）と、最新版で使っていない写真を消す
   */
  private async settle(state: Loaded): Promise<void> {
    if (!this.archive(state)) return;
    // 履歴か、未整理の写真が残っているときだけ整理する（整理済みなら何もしない）
    const pending =
      this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM revisions").one().n > 0 ||
      this.sql.exec("SELECT 1 FROM meta WHERE key = 'images_pending'").toArray().length > 0;
    if (!pending) return;
    // 整理中に別の要求が来ても重ねて走らせず、同じ整理の完了を待つ
    this.compacting ??= this.compact(state).finally(() => (this.compacting = null));
    await this.compacting;
  }

  private async compact(state: Loaded): Promise<void> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM revisions");
      this.sql.exec("DELETE FROM snapshots");
      this.sql.exec(
        "INSERT INTO snapshots (version, doc_json, created_at) VALUES (?, ?, ?)",
        state.version,
        JSON.stringify(state.doc.toJSON()),
        now,
      );
      this.sql.exec(
        // 履歴を消すと最後の更新時刻を求められなくなるので meta に残す。写真の整理が終わるまで images_pending を立てておく
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_edit_at', ?), ('images_pending', '1')",
        String(state.lastEditAt),
      );
    });
    // 写真の削除はトランザクションの外で行う。途中で失敗しても images_pending が残り、次の settle でやり直す
    await this.removeUnusedImages(state);
    this.sql.exec("DELETE FROM meta WHERE key = 'images_pending'");
  }

  /** 保存先にある自分の写真のうち、最新版の本文から参照されていないものを消す */
  private async removeUnusedImages(state: Loaded): Promise<void> {
    const bucket = this.env.IMAGES;
    const docId = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'doc_id'").toArray()[0]?.value;
    if (!bucket || !docId) return;
    // 本文が参照している写真のキー（src は「文書 ID/写真 ID」で、保存先のキーと同じ）
    const used = new Set<string>();
    state.doc.descendants((node) => {
      if (node.type.name === "image") used.add(String(node.attrs.src));
    });
    let kept = 0;
    let cursor: string | undefined;
    // 保存先の一覧はページ単位で返るので、最後まで順に見る
    do {
      const page = await bucket.list({ prefix: `${docId}/`, cursor });
      const unused = page.objects.map((o) => o.key).filter((key) => !used.has(key));
      kept += page.objects.length - unused.length;
      if (unused.length) await bucket.delete(unused);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    // 残した枚数で、写真の枚数を数え直す
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('image_count', ?)", String(kept));
  }

  /** 状態だけが変わる（本文は変わらない）リビジョンを記録する */
  private recordMarker(kind: "close" | "reopen", userId: string, state: Loaded, now: number): void {
    this.sql.exec(
      `INSERT INTO revisions (user_id, client_id, kind, from_version, to_version, steps_json, stats_json, created_at)
       VALUES (?, '', ?, ?, ?, '[]', ?, ?)`,
      userId,
      kind,
      state.version,
      state.version,
      JSON.stringify({ added: 0, deleted: 0 } satisfies RevisionStats),
      now,
    );
  }

  /** 「完了」にする。誰でもできるが、取り消せるのは完了にした本人だけ */
  private async onClose(ws: WebSocket, userId: string, state: Loaded): Promise<void> {
    if (this.archive(state)) return this.error(ws, "archived");
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('closed_by', ?), ('closed_at', ?)",
        userId,
        String(now),
      );
      this.recordMarker("close", userId, state, now);
    });
    state.closedBy = userId;
    state.closedAt = now;
    await this.broadcastArchive(state);
    // 完了にした時点で整理する（履歴と、使っていない写真を消す）
    await this.settle(state);
  }

  private async onReopen(ws: WebSocket, userId: string, state: Loaded): Promise<void> {
    // 本人が完了にした文書だけ戻せる。期限切れや続きの文書があるものは戻さない
    if (state.closedBy !== userId || state.successor !== null) return this.error(ws, "archived");
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM meta WHERE key IN ('closed_by', 'closed_at')");
      this.recordMarker("reopen", userId, state, now);
    });
    state.closedBy = null;
    state.closedAt = null;
    // 取り消した時点から、自動アーカイブの期限を数え直す
    state.lastEditAt = now;
    await this.broadcastArchive(state);
    await this.scheduleAlarm(null);
  }

  /** 本文を引き継いだ続きの文書を作り、その docId を記録する。冒頭に元の文書へのリンクを置く */
  private async createSuccessor(state: Loaded, origin: string, selfId: string): Promise<string | null> {
    // すでに作ってあればそれを返す（続きは 1 文書につき 1 つ）
    if (state.successor) return state.successor;
    const backHref = `${origin}/d/${selfId}`;
    // オリジンが不正でリンクにできないときは、リンクの段落を入れない
    const intro = isSafeHref(backHref)
      ? schema.node("paragraph", null, [schema.text("前の文書", [schema.marks.link.create({ href: backHref })])])
      : null;
    const doc = schema.node("doc", null, intro ? [intro, ...childrenOf(state.doc)] : childrenOf(state.doc));
    // 生成した docId がまれに既存の文書と重なったら（409）、別の ID で 3 回まで試す
    for (let i = 0; i < 3; i++) {
      const docId = generateDocId();
      const stub = this.env.DOC_ROOM.get(this.env.DOC_ROOM.idFromName(docId));
      const res = await stub.fetch("https://do/init", {
        method: "POST",
        body: JSON.stringify({ doc: doc.toJSON(), title: state.title }),
      });
      if (res.status === 409) continue;
      if (!res.ok) return null;
      this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('successor', ?)", docId);
      state.successor = docId;
      await this.broadcastArchive(state);
      return docId;
    }
    return null;
  }

  // ---- 接続数の制限 ----

  /** hello を送らないまま猶予を過ぎた接続を閉じる。まだ猶予中の接続があれば、その期限に再び確認する */
  async alarm(): Promise<void> {
    const helloNext = this.closeStale();
    const state = this.load();
    // 自動アーカイブの期限を過ぎていれば、ここで整理する
    if (state) await this.settle(state);
    await this.scheduleAlarm(helloNext);
  }

  /**
   * 次に起きる時刻を決める。hello の猶予切れと、自動アーカイブの期限のうち早いほう。
   * 期限は編集のたびには延ばさず、起きたときに最後の更新から数え直す
   */
  private async scheduleAlarm(helloNext: number | null): Promise<void> {
    const state = this.load();
    const candidates = [helloNext];
    if (state && !this.archive(state)) candidates.push(state.lastEditAt + this.archiveAfter());
    const times = candidates.filter((t): t is number => t !== null);
    if (!times.length) return;
    const next = Math.min(...times);
    const current = await this.ctx.storage.getAlarm();
    // もっと早いアラームがすでにあれば残す。過去の時刻のまま残っているアラームは掛け直す
    if (current === null || current > next || current <= Date.now()) await this.ctx.storage.setAlarm(next);
  }

  /** 猶予切れの未認証接続を閉じ、残る未認証接続のうち最も早い期限を返す */
  private closeStale(): number | null {
    const now = Date.now();
    let next: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      // 認証済みの接続と、接続時刻を持たない古い接続は対象外
      if (att?.userId || att?.connectedAt === undefined) continue;
      const deadline = att.connectedAt + HELLO_TIMEOUT_MS;
      if (deadline <= now) {
        try {
          ws.close(4408, "hello_timeout");
        } catch {
          // すでに閉じている
        }
      } else if (next === null || deadline < next) {
        next = deadline;
      }
    }
    return next;
  }

  /** 文書全体と同じ IP からの同時接続数が上限内なら true */
  private admit(ip: string): boolean {
    // 猶予切れの接続を先に閉じてから数える
    this.closeStale();
    let total = 0;
    let sameIp = 0;
    for (const ws of this.ctx.getWebSockets()) {
      // 閉じかけの接続は数えない
      if (ws.readyState !== WebSocket.OPEN) continue;
      total++;
      if ((ws.deserializeAttachment() as Attachment | null)?.ip === ip) sameIp++;
    }
    return total < MAX_SOCKETS_PER_DOC && sameIp < MAX_SOCKETS_PER_IP;
  }

  // ---- 補助 ----

  /** schema に宣言されていない属性を書き換える step は、適用しても無視されるだけなので受け付けない */
  private attrsDeclared(step: Step, doc: Node): boolean {
    if (step instanceof DocAttrStep) return Object.hasOwn(doc.type.spec.attrs ?? {}, step.attr);
    if (step instanceof AttrStep) {
      const node = doc.nodeAt(step.pos);
      return !!node && Object.hasOwn(node.type.spec.attrs ?? {}, step.attr);
    }
    return true;
  }

  private tooLarge(doc: Node): boolean {
    // 小さい文書では JSON 化を省く（1位置あたり40バイトを超えることはまずない）
    if (doc.nodeSize * 40 <= MAX_DOC_BYTES) return false;
    return encoder.encode(JSON.stringify(doc.toJSON())).length > MAX_DOC_BYTES;
  }

  /** 1接続あたり毎秒 WS_MESSAGES_PER_SECOND メッセージまで */
  private allow(ws: WebSocket): boolean {
    const now = Date.now();
    const r = this.rate.get(ws);
    if (!r || now - r.at >= 1000) {
      this.rate.set(ws, { at: now, count: 1 });
      return true;
    }
    return ++r.count <= WS_MESSAGES_PER_SECOND;
  }

  /** hello 済みの接続 */
  private sessions(except?: WebSocket): { ws: WebSocket; att: Attachment }[] {
    const out: { ws: WebSocket; att: Attachment }[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.userId) out.push({ ws, att });
    }
    return out;
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // 切断済み
    }
  }

  private error(ws: WebSocket, code: ErrorCode): void {
    this.send(ws, { type: "error", code });
  }

  private broadcast(msg: ServerMessage, except?: WebSocket): void {
    const data = JSON.stringify(msg);
    for (const { ws } of this.sessions(except)) {
      try {
        ws.send(data);
      } catch {
        // 切断済み
      }
    }
  }

  private broadcastPresence(except?: WebSocket): void {
    // 同じ人が複数のタブで接続していても 1 人として数える
    const userIds = [...new Set(this.sessions(except).map((s) => s.att.userId!))];
    this.broadcast({ type: "presence", userIds }, except);
  }
}
