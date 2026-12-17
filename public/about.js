// public/ は Vite が変換せずそのまま配信するので、TypeScript ではなく JavaScript で書く。
// 紹介ページ（about.html）は本体のビルドから切り離した静的ページで、ここはその一部。
// スクロール位置を各場面の進み具合（0〜1）として CSS 変数 --p に渡す
(function () {
  // 動きを減らす設定では、スクロールに合わせた演出をしない
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  var scenes = Array.prototype.slice.call(document.querySelectorAll(".scene"));
  var pars = Array.prototype.slice.call(document.querySelectorAll(".par"));
  var ticking = false;
  function clamp(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  function update() {
    ticking = false;
    var vh = window.innerHeight;
    scenes.forEach(function (el) {
      var r = el.getBoundingClientRect();
      // 場面の上端が画面の上端に来たとき 0、下端が画面の下端に来たとき 1。場面が画面より低ければ 1
      var span = r.height - vh;
      el.style.setProperty("--p", span > 0 ? clamp(-r.top / span).toFixed(4) : "1");
    });
    pars.forEach(function (el) {
      var r = el.getBoundingClientRect();
      // 画面の下から入り始めたとき 0、画面の上へ出きったとき 1
      el.style.setProperty("--p", clamp((vh - r.top) / (vh + r.height)).toFixed(4));
    });
  }
  // 指の位置を、狙うチェックボックスの中心に合わせる（拡大・移動の影響を受けない offset で測る）
  var fingers = Array.prototype.slice.call(document.querySelectorAll(".finger"));
  function placeFingers() {
    fingers.forEach(function (el) {
      var box = document.getElementById(el.getAttribute("data-target"));
      if (!box) return;
      el.style.setProperty("--x", box.offsetLeft + box.offsetWidth / 2 + "px");
      el.style.setProperty("--y", box.offsetTop + box.offsetHeight / 2 + "px");
    });
  }
  // スクロールのたびではなく、1 フレームに 1 回だけ計算する
  function request() { if (!ticking) { ticking = true; requestAnimationFrame(update); } }
  addEventListener("resize", placeFingers);
  placeFingers();
  addEventListener("scroll", request, { passive: true });
  addEventListener("resize", request);
  update();
})();
