// WebSocket と HTTP API の試験
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  J,
  api,
  createDoc,
  hello,
  insertText,
  openWs,
  BASE,
  d1Local,
  randomSecret,
  registerUser,
  sleep,
  uniqueIp,
} from "./helpers.mjs";

/** 1 文書を 1 接続で編集する。version はサーバーの応答で進める */
async function session() {
  const ip = uniqueIp();
  const user = await registerUser("テスター", ip);
  const docId = await createDoc(ip);
  const { ws, init } = await hello(docId, user);
  const s = { ip, user, docId, ws, version: init.version };
  s.send = async (steps, clientId = "c1") => {
    ws.sendJson({ type: "steps", version: s.version, clientId, steps });
    const m = await ws.until("steps");
    if (m.type === "steps") s.version = m.version;
    return m;
  };
  return s;
}

const textOf = (doc) =>
  (J(doc).match(/"text":"([^"]*)"/g) ?? []).map((t) => t.slice(8, -1)).join("");

test("セキュリティヘッダー", async () => {
  // 静的ファイル（/）と Worker の応答（/d/{docId}）の両方に付く
  for (const [path, status] of [["/", 200], ["/d/abcdefghijklmnopqrstuv", 404]]) {
    const res = await api(path, { headers: { "Sec-Fetch-Mode": "navigate" } });
    assert.equal(res.status, status, path);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-robots-tag"), "noindex");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  }
  // 静的ファイル（public/_headers）と Worker の応答で CSP が同じ
  const csp = async (path) => (await api(path)).headers.get("content-security-policy");
  assert.equal(await csp("/"), await csp("/d/abcdefghijklmnopqrstuv"));
  assert.equal(await csp("/about"), await csp("/api/docs/abcdefghijklmnopqrstuv/revisions"));
  const res = await api("/api/docs/abcdefghijklmnopqrstuv/revisions");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
});

test("プライバシーポリシーは紹介ページからたどれ、検索エンジンに載せる", async () => {
  const about = await (await api("/about")).text();
  assert.match(about, /<a href="\/privacy">プライバシーポリシー<\/a>/);
  const res = await api("/privacy");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-robots-tag"), null);
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  const html = await res.text();
  assert.match(html, /<h1>プライバシーポリシー<\/h1>/);
  assert.doesNotMatch(html, /fonts\.googleapis\.com/, "外部の書体は読み込まない");
  assert.equal((await api("/privacy.css")).status, 200);
});

test("文書 ID は 22 文字の base62", async () => {
  const docId = await createDoc();
  assert.match(docId, /^[0-9A-Za-z]{22}$/);
});

test("存在しない文書は 404 で、WebSocket も not_found で閉じる", async () => {
  assert.equal((await api("/api/docs/ZZZZZZZZZZZZZZZZZZZZZZ/revisions")).status, 404);
  assert.equal((await api("/api/docs/bad!/revisions")).status, 404);
  const ws = await openWs("ZZZZZZZZZZZZZZZZZZZZZZ");
  assert.deepEqual(await ws.next(), { type: "error", code: "not_found" });
});

test("hello なし・secret 不一致は unauthorized", async () => {
  const ip = uniqueIp();
  const user = await registerUser("認証", ip);
  const docId = await createDoc(ip);
  const ws = await openWs(docId);
  ws.sendJson({ type: "sync", version: 0 });
  assert.equal((await ws.next()).code, "unauthorized");
  ws.sendJson({ type: "hello", userId: user.userId, secret: randomSecret() });
  assert.equal((await ws.next()).code, "unauthorized");
  await sleep(200);
  assert.equal(ws.closeCode, 4401);
});

test("ping は自動応答で pong", async () => {
  const { ws } = await session();
  ws.send("ping");
  assert.equal((await ws.until("pong")).type, "pong");
});

test("step の検証", async () => {
  const s = await session();
  assert.equal((await s.send([insertText(1, "hello")])).type, "steps");

  // 古い version
  s.ws.sendJson({ type: "steps", version: 0, clientId: "c1", steps: [insertText(1, "x")] });
  assert.equal((await s.ws.next()).code, "version_mismatch");

  const invalid = async (step) => assert.equal((await s.send([step])).code, "invalid", J(step));
  // 文書の範囲外
  await invalid(insertText(999, "x"));
  // 写真の src が「文書 ID/写真 ID」の形式でない
  await invalid({ stepType: "replace", from: 1, to: 1, slice: { content: [{ type: "image", attrs: { src: "x" } }] } });
  // 許可していないスキームのリンク
  await invalid({
    stepType: "replace",
    from: 1,
    to: 1,
    slice: { content: [{ type: "text", text: "a", marks: [{ type: "link", attrs: { href: "javascript:1" } }] }] },
  });
  // 段落には checked 属性がない
  await invalid({ stepType: "attr", pos: 0, attr: "checked", value: true });
  // 文書の属性は変えられない
  await invalid({ stepType: "docAttr", attr: "x", value: 1 });

  // 段落をタスク化してからチェック属性を検証
  const wrap = await s.send([
    // 「hello」の段落（位置 0〜7）を task_list > task_item で包む
    {
      stepType: "replaceAround",
      from: 0,
      to: 7,
      gapFrom: 1,
      gapTo: 6,
      insert: 2,
      structure: true,
      slice: { content: [{ type: "task_list", content: [{ type: "task_item" }] }] },
    },
  ]);
  assert.equal(wrap.type, "steps");
  // pos 1 は task_item。schema にない属性と、真偽値でない checked は拒否される
  await invalid({ stepType: "attr", pos: 1, attr: "evil", value: 1 });
  await invalid({ stepType: "attr", pos: 1, attr: "checked", value: "yes" });
  assert.equal((await s.send([{ stepType: "attr", pos: 1, attr: "checked", value: true }])).type, "steps");
});

test("サイズ上限", async () => {
  const s = await session();
  // 「あ」は UTF-8 で 3 バイトなので約 90KB になる
  s.ws.sendJson({ type: "steps", version: s.version, clientId: "c1", steps: [insertText(1, "あ".repeat(30000))] });
  assert.equal((await s.ws.next()).code, "too_large", "WebSocket 1 メッセージ 64KB");
  s.ws.sendJson({ type: "title", version: s.version, title: "x".repeat(101) });
  assert.equal((await s.ws.next()).code, "too_large", "文書名 100 文字");

  // 文書全体 1MB
  let m;
  for (let i = 0; i < 25; i++) {
    // 1 回 60KB（1 メッセージの上限内）ずつ足し、文書全体の 1MB を超えさせる
    m = await s.send([insertText(1, "z".repeat(60000))]);
    if (m.type === "error") break;
    // 1 接続あたり毎秒 20 メッセージの制限に掛からないよう、途中で 1 秒空ける
    if (i % 15 === 14) await sleep(1100);
  }
  assert.equal(m.code, "too_large", "文書全体 1MB");
  assert.equal((await s.send([insertText(1, "small")])).type, "steps", "上限内の編集は受理");
});

test("複数 step のリビジョンと sync", async () => {
  const s = await session();
  await s.send([insertText(1, "hello")]);
  const before = s.version;
  // 1 メッセージで送った 3 step は 1 つのリビジョンになり、version は 3 進む
  const m = await s.send([insertText(2, "a"), insertText(3, "b"), insertText(4, "c")]);
  assert.equal(m.version, before + 3);

  s.ws.sendJson({ type: "sync", version: before });
  const synced = await s.ws.until("steps");
  assert.equal(synced.steps.length, 3);
  assert.equal(synced.clientIds.length, 3);

  s.ws.sendJson({ type: "sync", version: before + 1 });
  assert.equal((await s.ws.next()).code, "invalid", "リビジョンの途中からは再開できない");
  s.ws.sendJson({ type: "sync", version: s.version + 5 });
  assert.equal((await s.ws.next()).code, "invalid", "未来の version");
});

test("200 step ごとのスナップショットから過去版と最新版を再構成できる", async () => {
  const s = await session();
  await s.send([insertText(1, "hello")]);
  // 1 メッセージで 200 step を超えさせ、途中でスナップショットを作らせる
  const many = Array.from({ length: 210 }, () => insertText(2, "x"));
  assert.equal((await s.send(many)).type, "steps");

  const { revisions } = await (await api(`/api/docs/${s.docId}/revisions?limit=10`)).json();
  assert.ok(revisions.every((r) => r.name === "テスター"));
  const latest = await (await api(`/api/docs/${s.docId}/revisions/${revisions[0].revId}`)).json();
  const prev = await (await api(`/api/docs/${s.docId}/revisions/${revisions[1].revId}`)).json();
  assert.equal(latest.version, s.version);
  // 「hello」の 5 文字と x の 210 文字
  assert.equal(textOf(latest.doc).length, 215);
  assert.equal(textOf(prev.doc), "hello");

  s.ws.close();
  const { init } = await hello(s.docId, s.user);
  assert.equal(J(init.doc), J(latest.doc), "再接続後の init が最新版と一致");
});

test("1 接続あたり毎秒 20 メッセージまで", async () => {
  const { ws } = await session();
  // hello などで数えた分が残らないよう、新しい 1 秒の窓になるまで待つ
  await sleep(1100);
  // D1 を使わず即座に invalid が返るメッセージで、処理時間が 1 秒の窓をまたがないようにする
  for (let i = 0; i < 25; i++) ws.sendJson({ type: "unknown" });
  const got = [];
  for (let i = 0; i < 25; i++) got.push(await ws.next(2000));
  assert.equal(got.filter((m) => m.code === "invalid").length, 20);
  assert.equal(got.filter((m) => m.code === "rate_limited").length, 5);
});

test("ユーザー API", async () => {
  const ip = uniqueIp();
  const user = await registerUser("旧名", ip);
  const docId = await createDoc(ip);
  const { ws } = await hello(docId, user);
  ws.sendJson({ type: "steps", version: 0, clientId: "c1", steps: [insertText(1, "a")] });
  await ws.until("steps");

  const patch = (secret, body) =>
    api("/api/users/me", {
      method: "PATCH",
      ip,
      headers: secret ? { "X-User-Id": user.userId, "X-User-Secret": secret } : {},
      body: J(body),
    });
  assert.equal((await patch(randomSecret(), { name: "hack" })).status, 401);
  assert.equal((await patch(null, { name: "hack" })).status, 401);
  const ok = await patch(user.secret, { name: "  新しい\u0000名前​  " });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).name, "新しい名前", "制御文字の除去と trim");
  assert.equal((await patch(user.secret, { name: "x".repeat(21) })).status, 400);
  assert.equal((await patch(user.secret, { name: "   " })).status, 400);
  // 上限は文字数で数える（絵文字 1 つも 1 文字）
  assert.equal((await patch(user.secret, { name: "😀".repeat(20) })).status, 200);

  const steal = await api("/api/users", { method: "POST", ip, body: J({ ...user, secret: randomSecret(), name: "x" }) });
  assert.equal(steal.status, 409, "他人の userId で再登録");
  const resend = await api("/api/users", { method: "POST", ip, body: J({ ...user, name: "again" }) });
  assert.equal(resend.status, 200, "同じ secret の再送は成功扱い");

  const { revisions } = await (await api(`/api/docs/${docId}/revisions?limit=1`)).json();
  assert.equal(revisions[0].name, "😀".repeat(20), "過去の差分にも新しい名前");
});

test("文書作成とユーザー登録の IP レート制限", async () => {
  const ip = uniqueIp();
  const docs = [];
  // 同じ IP から 60 秒に 10 回まで。11 回目は 429
  for (let i = 0; i < 11; i++) docs.push((await api("/api/docs", { method: "POST", ip })).status);
  assert.deepEqual(docs, [...Array(10).fill(201), 429]);

  const users = [];
  for (let i = 0; i < 11; i++) {
    const body = J({ userId: crypto.randomUUID(), secret: randomSecret(), name: `u${i}` });
    users.push((await api("/api/users", { method: "POST", ip, body })).status);
  }
  assert.deepEqual(users, [...Array(10).fill(201), 429]);
});

test("文書作成の全体上限", async () => {
  const minute = Math.floor(Date.now() / 60_000);
  // tests/run.mjs で上限を 1000 にしている。次の 1 分にまたがっても上限に達しているよう、2 分ぶん埋めておく
  d1Local(`INSERT OR REPLACE INTO create_quota (minute, count) VALUES (${minute}, 1000), (${minute + 1}, 1000)`);
  try {
    assert.equal((await api("/api/docs", { method: "POST" })).status, 429);
  } finally {
    d1Local("DELETE FROM create_quota");
  }
  assert.equal((await api("/api/docs", { method: "POST" })).status, 201);
});

test("WebSocket の同時接続数と接続回数の上限", async () => {
  const docId = await createDoc();
  const ip = uniqueIp();
  const sockets = [];
  // 同じ IP から同時に張れるのは 20 本まで
  for (let i = 0; i < 20; i++) sockets.push(await openWs(docId, ip));
  await assert.rejects(openWs(docId, ip), "同じ IP から 21 本目はつながらない");
  // 別の IP からならつながる
  const other = await openWs(docId);
  for (const ws of [...sockets, other]) ws.close();

  // 同じ IP からの接続は 1 分に 60 回まで（文書をまたいで数える）
  const ip2 = uniqueIp();
  const results = [];
  for (let i = 0; i < 61; i++) {
    results.push(await openWs(docId, ip2).then((ws) => (ws.close(), "ok"), () => "rejected"));
  }
  assert.deepEqual(results, [...Array(60).fill("ok"), "rejected"]);
});

test("hello を送らない接続は 10 秒で閉じられる", async () => {
  const docId = await createDoc();
  const ws = await openWs(docId);
  // ping は hello の代わりにならない（wrangler dev では、何も送らない接続だと閉じる処理が最後まで届かない）
  ws.send("ping");
  await sleep(12_000);
  assert.equal(ws.closeCode, 4408);
});

test("完了にすると誰も編集できず、取り消せるのは完了にした本人だけ", async () => {
  const s = await session();
  await s.send([insertText(1, "memo")]);
  const other = await registerUser("他人");
  const { ws: ws2 } = await hello(s.docId, other);

  s.ws.sendJson({ type: "close" });
  const closed = await s.ws.until("archive");
  assert.equal(closed.archive.reason, "manual");
  assert.equal(closed.archive.userId, s.user.userId);
  assert.equal(closed.archive.name, "テスター");
  assert.equal((await ws2.until("archive")).archive.reason, "manual", "他の接続にも届く");

  for (const msg of [
    { type: "steps", version: s.version, clientId: "c2", steps: [insertText(1, "x")] },
    { type: "title", version: s.version, title: "変更" },
    { type: "restore", revId: 1 },
    { type: "close" },
    { type: "reopen" },
  ]) {
    ws2.sendJson(msg);
    assert.equal((await ws2.until("error")).code, "archived", msg.type);
  }
  const { init } = await hello(s.docId, other);
  assert.equal(init.archive.reason, "manual", "あとから開いた人にも届く");

  s.ws.sendJson({ type: "reopen" });
  assert.equal((await s.ws.until("archive")).archive, null);
  assert.equal((await s.send([insertText(1, "x")])).type, "steps", "取り消し後は編集できる");

  // 完了した時点で履歴は整理され、確定版だけが残る。取り消し後の記録はそこから始まる
  const { revisions } = await (await api(`/api/docs/${s.docId}/revisions?limit=5`)).json();
  assert.deepEqual(
    revisions.map((r) => r.kind),
    ["steps", "reopen"],
  );
});

test("完了した文書から、本文を引き継いだ続きの文書を作れる", async () => {
  const s = await session();
  await s.send([insertText(1, "続きの元")]);
  s.ws.sendJson({ type: "title", version: s.version, title: "週報" });
  await s.ws.until("title");
  assert.equal((await api(`/api/docs/${s.docId}/continue`, { method: "POST" })).status, 409, "完了前は作れない");

  s.ws.sendJson({ type: "close" });
  await s.ws.until("archive");
  // 2 つ同時に送り、続きが 1 つしか作られないことを確かめる
  const [r1, r2] = await Promise.all([
    api(`/api/docs/${s.docId}/continue`, { method: "POST" }),
    api(`/api/docs/${s.docId}/continue`, { method: "POST" }),
  ]);
  const { docId } = await r1.json();
  assert.equal((await r2.json()).docId, docId, "同時に押しても続きは 1 つ");
  assert.match(docId, /^[0-9A-Za-z]{22}$/);
  assert.equal((await s.ws.until("archive")).archive.successor, docId);

  const { init } = await hello(docId, s.user);
  assert.equal(init.title, "週報");
  assert.equal(init.archive, null);
  // 続きの文書の冒頭には、元の文書へのリンク「前の文書」が入る
  assert.equal(init.doc.content[0].content[0].text, "前の文書");
  assert.equal(init.doc.content[0].content[0].marks[0].attrs.href, `${BASE}/d/${s.docId}`);
  assert.equal(textOf(init.doc), "前の文書続きの元");

  s.ws.sendJson({ type: "reopen" });
  assert.equal((await s.ws.until("error")).code, "archived", "続きがある文書は取り消せない");
});

/** 写真として受け付けられる最小のバイト列（形式は先頭で判定する） */
const fakeWebp = (n = 64) => {
  const b = new Uint8Array(n);
  b.set(new TextEncoder().encode("RIFF"), 0);
  b.set(new TextEncoder().encode("WEBP"), 8);
  return b;
};
const imageNode = (src) => ({ type: "image", attrs: { src, width: 10, height: 10 } });
const insertImage = (pos, src) => ({ stepType: "replace", from: pos, to: pos, slice: { content: [imageNode(src)] } });

async function upload(s, body = fakeWebp(), { ip = uniqueIp(), auth = true } = {}) {
  const headers = { "Content-Type": "image/webp" };
  if (auth) Object.assign(headers, { "X-User-Id": s.user.userId, "X-User-Secret": s.user.secret });
  return api(`/api/docs/${s.docId}/images`, { method: "POST", body, headers, ip });
}

test("写真の送信・配信と検証", async () => {
  const s = await session();
  const res = await upload(s);
  assert.equal(res.status, 201);
  const { src } = await res.json();
  assert.match(src, new RegExp(`^${s.docId}/[0-9A-Za-z]{22}$`));
  const got = await api(`/api/images/${src}`);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("content-type"), "image/webp");
  assert.match(got.headers.get("cache-control"), /immutable/);
  assert.equal((await got.arrayBuffer()).byteLength, 64);

  assert.equal((await upload(s, fakeWebp(), { auth: false })).status, 401, "名前登録が必要");
  assert.equal((await upload(s, new TextEncoder().encode("<svg onload=alert(1)>"))).status, 400, "写真以外は拒否");
  assert.equal((await upload(s, fakeWebp(2 * 1024 * 1024 + 1))).status, 413, "2MB まで");
  assert.equal((await api(`/api/images/${s.docId}/ZZZZZZZZZZZZZZZZZZZZZZ`)).status, 404);
  // パスを遡る指定は通らない
  assert.equal((await api("/api/images/..%2F..%2Fx")).status, 404);

  assert.equal((await s.send([insertImage(0, src)])).type, "steps", "置いた写真は本文に入れられる");
  s.ws.sendJson({ type: "steps", version: s.version, clientId: "c1", steps: [insertImage(0, "https://evil.example/x.png")] });
  assert.equal((await s.ws.until("error")).code, "invalid", "外部の画像は本文に入れられない");
});

test("写真は 1 文書 20 枚まで", async () => {
  const s = await session();
  const statuses = [];
  // IP ごとの回数制限（60 秒あたり 10 回）に掛からないよう、IP を変えて送る
  for (let i = 0; i < 21; i++) statuses.push((await upload(s)).status);
  assert.deepEqual(statuses, [...Array(20).fill(201), 409]);
});

test("完了すると最新版だけが残り、履歴と使っていない写真は消える", async () => {
  const s = await session();
  const [a, b] = [await (await upload(s)).json(), await (await upload(s)).json()];
  await s.send([insertImage(0, a.src)]);
  await s.send([insertImage(0, b.src)]);
  await s.send([{ stepType: "replace", from: 0, to: 1 }]); // b を消す
  await s.send([insertText(2, "確定")]); // 残った写真の次の段落に書く
  const before = (await (await api(`/api/docs/${s.docId}/revisions`)).json()).revisions.length;
  assert.ok(before >= 4);

  s.ws.sendJson({ type: "close" });
  await s.ws.until("archive");
  // archive を配ったあとに整理（履歴と使っていない写真の削除）が走るので、終わるのを待つ
  await sleep(300);
  const { revisions } = await (await api(`/api/docs/${s.docId}/revisions`)).json();
  assert.deepEqual(revisions, [], "履歴は消える");
  assert.equal((await api(`/api/images/${a.src}`)).status, 200, "最新版で使っている写真は残る");
  assert.equal((await api(`/api/images/${b.src}`)).status, 404, "使っていない写真は消える");

  const { init } = await hello(s.docId, s.user);
  assert.equal(init.version, s.version, "版の番号はそのまま");
  assert.equal(init.doc.content[0].type, "image");
  assert.match(J(init.doc), /確定/);
});

test("リンクは http・https・mailto だけを受け付ける", async () => {
  const s = await session();
  await s.send([insertText(1, "abc")]);
  // 「abc」（位置 1〜4）にリンクを付ける
  const addLink = (href) => ({ stepType: "addMark", from: 1, to: 4, mark: { type: "link", attrs: { href } } });
  // 先頭に空白があるものや、文字列でないものも拒否される
  for (const href of ["javascript:alert(1)", "data:text/html,x", "ftp://example.com", " https://x.test", 5]) {
    assert.equal((await s.send([addLink(href)])).code, "invalid", String(href));
  }
  for (const href of ["https://example.com/a?b=1", "http://example.com", "mailto:a@example.com"]) {
    assert.equal((await s.send([addLink(href)])).type, "steps", href);
  }
});

test("文書の HTML に本文が埋め込まれる（JavaScript を実行しない読み手向け）", async () => {
  const s = await session();
  const t = (text, marks) => ({ type: "text", text, ...(marks ? { marks } : {}) });
  await s.send([
    {
      stepType: "replace",
      from: 0,
      to: 2,
      slice: {
        content: [
          {
            type: "paragraph",
            content: [
              t("<script>alert(1)</script> & "),
              t("太字", [{ type: "strong" }]),
              t(" "),
              t("リンク", [{ type: "link", attrs: { href: 'https://example.com/?a=1&b="x"' } }]),
            ],
          },
          {
            type: "task_list",
            content: [
              { type: "task_item", attrs: { checked: true }, content: [t("済み")] },
              { type: "task_item", content: [t("未完了")] },
            ],
          },
        ],
      },
    },
  ]);
  s.ws.sendJson({ type: "title", version: s.version, title: "<b>会議</b>" });
  await s.ws.until("title");

  const res = await api(`/d/${s.docId}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-robots-tag"), "noindex");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  const html = await res.text();
  assert.match(html, /<title>&lt;b&gt;会議&lt;\/b&gt; \| docshare<\/title>/);
  assert.match(html, /<meta name="description" content="&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; 太字 リンク 済み 未完了">/);
  assert.ok(!html.includes("<script>alert"), "本文はエスケープされる");
  assert.match(html, /<strong>太字<\/strong>/);
  assert.match(html, /<a href="https:\/\/example.com\/\?a=1&amp;b=&quot;x&quot;" rel="noopener noreferrer nofollow" target="_blank">リンク<\/a>/);
  assert.match(html, /<li data-checked="true">☑ 済み<\/li><li data-checked="false">☐ 未完了<\/li>/);
  assert.match(html, /<script type="module"/, "ブラウザでは通常どおり SPA が動く");

  const missing = await api("/d/ZZZZZZZZZZZZZZZZZZZZZZ");
  assert.equal(missing.status, 404);
  assert.equal((await api("/d/short")).status, 404);
  assert.equal(await (await api("/robots.txt")).text(), "User-agent: *\nAllow: /\n");
});
