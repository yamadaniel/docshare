// トップ画面。新しい文書の作成、「自分の文書」と「最近開いた文書」の一覧を出す。
import { h, toast } from "./dom";
import { nameModal } from "./modal";
import type { PageContext } from "./docPage";
import { loadRecent } from "./recent";
import { loadSaved, markCreated, unsaveDoc } from "./saved";
import { createThemeToggle } from "./theme";
import { renameUser } from "./user";

function formatDate(ms: number): string {
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("ja-JP", { month: "numeric", day: "numeric" });
}

export function renderHome(app: HTMLElement, ctx: PageContext, navigate: (path: string) => void): () => void {
  document.title = "docshare";
  const nameChip = h("button", { class: "name-chip", type: "button", title: "名前を変更" }, ctx.getUser().name);
  nameChip.addEventListener("click", () => {
    void nameModal({
      title: "名前を変更",
      description: "過去の編集履歴の名前も新しい名前で表示される。",
      initial: ctx.getUser().name,
      dismissable: true,
      async submit(name) {
        const next = await renameUser(ctx.getUser(), name);
        ctx.setUser(next);
        nameChip.textContent = next.name;
      },
    });
  });

  const themeToggle = createThemeToggle();
  const newBtn = h("button", { class: "btn primary new-btn", type: "button" }, "新しい文書");
  newBtn.addEventListener("click", async () => {
    // 二重に作らないよう、結果が出るまで押せなくする
    newBtn.disabled = true;
    try {
      const res = await fetch("/api/docs", { method: "POST" });
      if (res.status === 429) throw new Error("作成が多すぎる。少し待ってから再試行");
      if (!res.ok) throw new Error("作成に失敗した");
      const { docId } = (await res.json()) as { docId: string };
      // この端末で作った文書として記録する（「自分の文書」に入り、「自分の文書に追加」は出ない）
      markCreated(docId);
      navigate(`/d/${docId}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : "作成に失敗した");
      newBtn.disabled = false;
    }
  });

  const docLink = (docId: string, title: string, time: number) =>
    h(
      "a",
      { class: "recent-link", href: `/d/${docId}` },
      h("span", { class: "recent-title" }, title || "無題の文書"),
      h("span", { class: "recent-time" }, formatDate(time)),
    );

  /** 「自分の文書」。外すボタンつき */
  const savedSection = h("div", { class: "saved-section" });
  const renderSaved = () => {
    const saved = loadSaved();
    savedSection.replaceChildren(
      saved.length
        ? h(
            "ul",
            { class: "recent-list saved-list" },
            ...saved.map((d) => {
              const remove = h(
                "button",
                { class: "saved-remove", type: "button", title: "自分の文書から外す", "aria-label": `「${d.title || "無題の文書"}」を自分の文書から外す` },
                "×",
              );
              remove.addEventListener("click", () => {
                unsaveDoc(d.docId);
                renderSaved();
                toast("自分の文書から外しました");
              });
              return h("li", null, docLink(d.docId, d.title, d.savedAt), remove);
            }),
          )
        : h("p", { class: "empty-note" }, "リンクから開いた文書は「自分の文書に追加」で、ここに残せます。"),
    );
  };
  renderSaved();

  const recent = loadRecent();
  app.replaceChildren(
    h(
      "div",
      { class: "page" },
      h("div", { class: "home-head" }, h("h1", null, "docshare"), h("div", { class: "home-actions" }, themeToggle.el, nameChip)),
      newBtn,
      h("h2", { class: "section-title" }, "自分の文書"),
      savedSection,
      h("h2", { class: "section-title" }, "最近開いた文書"),
      recent.length
        ? h(
            "ul",
            { class: "recent-list opened-list" },
            ...recent.map((d) => h("li", null, docLink(d.docId, d.title, d.openedAt))),
          )
        : h("p", { class: "empty-note" }, "まだ文書を開いていない。"),
      // 紹介ページは SPA の外の静的 HTML なので、data-reload でページごと読み込む
      h("p", { class: "about-link" }, h("a", { href: "/about", "data-reload": "" }, "docshare とは")),
    ),
  );
  // 画面を離れるとき、テーマ変更の通知を止める
  return () => themeToggle.destroy();
}
