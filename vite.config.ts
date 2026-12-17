// フロント（index.html と src/client）のビルド設定。出力先の dist/client を Worker が静的ファイルとして配信する。
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
    target: "es2022",
  },
});
