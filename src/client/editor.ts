// ProseMirror の EditorState / EditorView を作る。キーマップ・入力規則・履歴などのプラグインをここでまとめる。
import { EditorState, type Plugin, type Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import type { Node } from "prosemirror-model";
import { keymap } from "prosemirror-keymap";
import { history, undo, redo } from "prosemirror-history";
import { inputRules } from "prosemirror-inputrules";
import { baseKeymap, chainCommands, toggleMark } from "prosemirror-commands";
import { schema } from "../shared/schema";
import {
  autoLinkRule,
  handleLinkPaste,
  handleTaskBoxEvent,
  insertHardBreak,
  openLinkOnModClick,
  splitTask,
  taskInputRule,
  unwrapTaskAtStart,
} from "./commands";

export function emptyDoc(): Node {
  return schema.node("doc", null, [schema.node("paragraph")]);
}

export function createState(doc: Node, extraPlugins: Plugin[] = []): EditorState {
  return EditorState.create({
    doc,
    plugins: [
      inputRules({ rules: [taskInputRule, autoLinkRule] }),
      // 独自のキーマップを baseKeymap より前に置き、Enter・Backspace をタスク用の処理で先に受ける
      keymap({
        "Mod-b": toggleMark(schema.marks.strong),
        "Mod-i": toggleMark(schema.marks.em),
        "Mod-u": toggleMark(schema.marks.underline),
        "Mod-z": undo,
        "Shift-Mod-z": redo,
        "Mod-y": redo,
        Enter: splitTask,
        "Shift-Enter": insertHardBreak,
        // 行頭以外では false を返し、baseKeymap の通常の Backspace に回る
        Backspace: chainCommands(unwrapTaskAtStart),
      }),
      keymap(baseKeymap),
      history(),
      // 同期用の collab プラグインなどは呼び出し側から渡す
      ...extraPlugins,
    ],
  });
}

export interface EditorOptions {
  state: EditorState;
  onTransaction?: (tr: Transaction, view: EditorView) => void;
  onUpdate?: (view: EditorView) => void;
  /** Ctrl / Cmd + K：リンクの入力 */
  onLinkShortcut?: () => void;
}

export function createView(mount: HTMLElement, opts: EditorOptions): EditorView {
  const view: EditorView = new EditorView(mount, {
    state: opts.state,
    attributes: { class: "editor", spellcheck: "false", "aria-label": "本文" },
    handleDOMEvents: {
      // チェックボックスは mousedown で処理し、既定の動作を止めてフォーカス（キーボードの開閉）を変えない
      mousedown: handleTaskBoxEvent,
      // フォーカスの出入りでツールバー（リンクの操作バー）を更新する
      focus: (v) => {
        opts.onUpdate?.(v);
        return false;
      },
      blur: (v) => {
        opts.onUpdate?.(v);
        return false;
      },
    },
    handlePaste: (v, event) => handleLinkPaste(v, event),
    handleClick: (v, pos, event) => openLinkOnModClick(v, pos, event),
    handleKeyDown(_v, event) {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k" && opts.onLinkShortcut) {
        event.preventDefault();
        opts.onLinkShortcut();
        return true;
      }
      return false;
    },
    dispatchTransaction(tr) {
      // 先に state を更新してから通知する（コールバックは更新後の view.state を読む）
      view.updateState(view.state.apply(tr));
      opts.onTransaction?.(tr, view);
      opts.onUpdate?.(view);
    },
  });
  return view;
}
