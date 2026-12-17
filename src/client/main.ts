// フロントの入口。パスで画面を切り替える SPA（/ はトップ、/d/{docId} は文書、それ以外は 404 表示）。
// 初回アクセスでは名前を登録させてから描画する。
import "./style.css";
import { DOC_ID_RE } from "../shared/constants";
import { renderDocPage, type PageContext } from "./docPage";
import { h } from "./dom";
import { renderHome } from "./home";
import { nameModal } from "./modal";
import { loadUser, registerUser, saveUser, type User } from "./user";

const app = document.getElementById("app")!;
let cleanup: (() => void) | null = null;
let user: User;

function renderNotFound(): void {
  cleanup?.();
  cleanup = null;
  document.title = "404 | docshare";
  app.replaceChildren(
    h(
      "div",
      { class: "page notfound" },
      h("p", { class: "code" }, "404"),
      h("p", null, "文書が見つからない"),
      h("a", { href: "/" }, "トップへ戻る"),
    ),
  );
}

const ctx: PageContext = {
  getUser: () => user,
  setUser(next) {
    user = next;
    saveUser(next);
  },
  showNotFound: renderNotFound,
  navigate: (path) => navigate(path),
};

function route(): void {
  cleanup?.();
  cleanup = null;
  const path = location.pathname;
  // /d/{docId}（末尾の / は任意）。docId の形式が合わなければ 404 にする
  const m = /^\/d\/([^/]+)\/?$/.exec(path);
  if (path === "/") cleanup = renderHome(app, ctx, navigate);
  else if (m && DOC_ID_RE.test(m[1])) cleanup = renderDocPage(app, m[1], ctx);
  else renderNotFound();
}

function navigate(path: string): void {
  history.pushState(null, "", path);
  route();
}

// 同一オリジンのリンクは SPA 内遷移にする
document.addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest?.("a");
  // target 指定・data-reload（SPA の外の静的ページ）・修飾キー付きのクリックなどはブラウザに任せる
  if (!a || a.target || a.hasAttribute("data-reload") || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin) return;
  e.preventDefault();
  navigate(url.pathname);
});
// ブラウザの戻る・進むでも、同じ振り分けで描き直す
window.addEventListener("popstate", route);

async function start(): Promise<void> {
  const stored = loadUser();
  if (stored) {
    user = stored;
  } else {
    // 初回アクセス：閉じられないモーダルで名前を登録する
    await nameModal({
      title: "名前を入力",
      description: "編集履歴に表示されます。あとから変えられます。",
      dismissable: false,
      async submit(name) {
        user = await registerUser(name);
      },
    });
  }
  route();
}

void start();
