// public/ は Vite が変換せずそのまま配信するので、TypeScript ではなく JavaScript で書く。
// 描画前に同期で実行させるため、<head> から通常の <script>（module ではない）で読み込む。
// CSP が script-src 'self' でインラインスクリプトを許さないため、外部ファイルにしている。
// 選んだテーマを描画前に適用する（ちらつき防止）
try {
  var t = localStorage.getItem("ds.theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (e) {}
