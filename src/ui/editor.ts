import { CONFIG, PRICE_TIERS } from '../config';
import {
  cleanText,
  isProp,
  loadStages,
  newStageData,
  newStageId,
  normalizeStageData,
  npcNodes,
  saveStages,
  SIDES,
  spotCells,
  STAGE_LIMITS,
  TIER_RANDOM,
  validateStage,
  type CustomCam,
  type CustomShelf,
  type CustomStageData,
} from '../game/customStage';
import type { Side } from '../game/stages';
import { STORE_CATS } from '../game/storeCats';
import { TestPlay, type TestRole } from '../game/testplay';
import { WALL_T } from '../game/world';
import { EditorView, shelfHeight, type ViewMode } from './editorView';
import { PaletteEditor } from './paletteEditor';

type Tool = 'select' | 'shelf' | 'cam' | 'erase';

type Sel = { kind: 'shelf' | 'cam'; i: number } | { kind: 'exit' };

/** マス座標（小数）。左上が原点 */
interface Pt {
  x: number;
  y: number;
  /** ポインタの下に見えている棚（data.shelves のインデックス。無ければ -1）。斜めの視点では床の点だけでは棚を選べないため */
  shelf?: number;
}

/** layout=棚・カメラの配置 / palette=店内モジュールの色 */
type Mode = 'layout' | 'palette';

interface CellRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** ポインタの下にある、つかめるもの */
type Grab =
  | { kind: 'aim'; i: number }
  | { kind: 'cam'; i: number }
  /** 選択中の棚の四方に出る、盗める面の切り替えボタン */
  | { kind: 'side'; i: number; side: Side }
  /** 棚の四隅のハンドル。(fx, fy) は動かない側（対角）のマス */
  | { kind: 'handle'; i: number; fx: number; fy: number }
  | { kind: 'shelf'; i: number }
  | { kind: 'exit' };

/** ドラッグ中の操作。before は開始時点のステージ（取り消し・元に戻す用のJSON） */
type Drag = (
  | { kind: 'new-shelf'; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'move-shelf'; i: number; dx: number; dy: number }
  | { kind: 'resize-shelf'; i: number; fx: number; fy: number }
  | { kind: 'new-cam'; cam: CustomCam }
  | { kind: 'move-cam'; i: number; dx: number; dy: number }
  | { kind: 'aim-cam'; i: number }
  | { kind: 'exit'; dx: number }
  | { kind: 'erase' }
) & { before: string };

/** マス目の外側の余白（マス単位）。上は出口の表示がある分だけ広い */
const PAD = 1.2;
const PAD_TOP = 1.9;
const UNDO_MAX = 100;
/** ドラッグ中に店内の 3D 表示を作り直す間隔の下限（ms）。枠やハンドルはその間も毎回描く */
const STORE_REBUILD_MS = 120;

/**
 * 棚の種類（右パネルのボタン）。データ上は CustomShelf の kind と low の組み合わせ:
 * tall=高い棚（kind なし。盗める面が1つなら壁面ケース、それ以外はゴンドラの見た目） / island=平台（low）/ ほかは kind そのまま
 */
type KindChoice = 'tall' | 'gondola' | 'wall' | 'island' | 'register' | 'basket';

const KIND_CHOICES: readonly { id: KindChoice; name: string; note: string }[] = [
  { id: 'tall', name: '高い棚', note: '見た目はおまかせ（壁際は壁面ケース）' },
  { id: 'gondola', name: 'ゴンドラ', note: '両面の棚。端にエンド看板' },
  { id: 'wall', name: '壁面ケース', note: '片面＋背板＋上の看板' },
  { id: 'island', name: '平台', note: '低い。視線は通る' },
  { id: 'register', name: 'レジ台', note: '小物。盗めない・視線は通る' },
  { id: 'basket', name: 'カゴ置き場', note: '小物。盗めない・視線は通る' },
];

function kindChoiceOf(s: CustomShelf): KindChoice {
  return s.kind ?? (s.low ? 'island' : 'tall');
}

/** 棚の種類を変える。小物にしたときは棚だけの設定（盗める面・売り場・看板・ラベル）を落とす */
function applyKindChoice(s: CustomShelf, k: KindChoice): void {
  delete s.kind;
  s.low = k === 'island' || k === 'register' || k === 'basket';
  if (k === 'gondola' || k === 'wall' || k === 'register' || k === 'basket') s.kind = k;
  if (isProp(s)) {
    delete s.off;
    delete s.cat;
    delete s.sign;
    s.label = '';
    s.tier = TIER_RANDOM;
  }
}

const PROP_NAMES: Record<string, string> = { register: 'レジ', basket: 'カゴ' };

const TOOL_HINTS: Record<Tool, string> = {
  select:
    'クリックで選択、ドラッグで移動。棚は四隅の□で大きさ、カメラは注視点の○で向きを変える。出口（緑）もドラッグで動く。Delete で削除。カメラに映る盗める面は赤くなる',
  shelf: '空いているマスをドラッグして棚を描く（料金帯・種類・売り場は右のパネルで選ぶ。レジ台などの小物も同じように描く）。描いた棚はクリックで選択でき、ドラッグで移動、四隅の□で大きさを変えられる',
  cam: '置きたい場所から、映したい場所（注視点）までドラッグ。置いたカメラはドラッグで移動、注視点の○で向きを変えられる',
  erase: '棚・カメラをクリック（またはなぞる）と消える',
};

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const snapHalf = (v: number) => Math.round(v * 2) / 2;

/** 料金帯のポイントの範囲（例: 300〜499pt） */
function tierRange(i: number): string {
  const min = PRICE_TIERS[i].min;
  if (i === 0) return `${min}pt〜`;
  const upper = PRICE_TIERS[i - 1].min - 1;
  return min <= 0 ? `〜${upper}pt` : `${min}〜${upper}pt`;
}

/**
 * ステージエディタ。マス目の上をドラッグ・クリックして、棚（料金帯・高さ）・カメラ（位置と向き）・
 * 出口を配置し、広さとNPC人数を決める。編集内容はブラウザに自動保存され、
 * その場で1人テストプレイできる。保存したステージはルーム作成のステージ選択に出る。
 *
 * 配置ビューは、ゲームと同じ 3D の店内（editorView.ts）の上に、操作用の表示（選択枠・ハンドル・カメラの印など）を
 * 2D キャンバスで重ねたもの。真上と斜め（ゲームの観戦と同じ角度）を切り替えられる。
 * 「色」に切り替えると、店内モジュールの色の調整（paletteEditor.ts）になる。
 */
export class StageEditor {
  private root: HTMLDivElement;
  /** 操作用の表示を描く 2D キャンバス（3D の上に重ねる。ポインタ操作もここで受ける） */
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private view: EditorView;
  private mode: Mode = 'layout';
  /** 色の調整ビュー（初めて開いたときに作る） */
  private palette: PaletteEditor | null = null;
  private redrawTimer = 0;
  private stages: CustomStageData[];
  private cur: CustomStageData;
  private tool: Tool = 'shelf';
  /** これから描く棚の料金帯と高さ（棚を選択するとその棚の値に合わせる） */
  private brushTier = PRICE_TIERS.length - 1;
  private brushKind: KindChoice = 'tall';
  /** これから描く棚の売り場（'' はおまかせ） */
  private brushCat = '';
  private sel: Sel | null = null;
  private drag: Drag | null = null;
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private showFov = true;
  private showNpc = false;
  /** 1マスの表示サイズ（CSSピクセル。斜めの視点では店の中央あたりでの値） */
  private cell = 20;
  private dpr = 1;
  private hover: Pt | null = null;
  private testPlay: TestPlay | null = null;
  private deleteArmTimer = 0;
  private disposed = false;

  constructor(
    private parent: HTMLElement,
    private onExit: () => void,
  ) {
    this.stages = loadStages();
    if (this.stages.length === 0) this.stages.push(newStageData('ステージ1'));
    this.cur = this.stages[0];

    this.root = document.createElement('div');
    this.root.className = 'editor';
    this.root.innerHTML = `
      <div class="ed-top">
        <button class="btn" id="ed-back">← タイトルへ</button>
        <h1>ステージエディタ</h1>
        <div class="ed-tools">
          <button class="ed-tool" data-mode="layout">🧱 配置</button>
          <button class="ed-tool" data-mode="palette">🎨 色</button>
        </div>
        <div class="ed-layout-tools" id="ed-layout-tools">
          <div class="ed-tools" id="ed-tools">
            <button class="ed-tool" data-tool="select">↖ 選択・移動</button>
            <button class="ed-tool" data-tool="shelf">▦ 棚を描く</button>
            <button class="ed-tool" data-tool="cam">📷 カメラを置く</button>
            <button class="ed-tool" data-tool="erase">⌫ 消す</button>
          </div>
          <div class="ed-tools">
            <button class="ed-tool" id="ed-undo" title="元に戻す（Ctrl/⌘+Z）">↶</button>
            <button class="ed-tool" id="ed-redo" title="やり直す（Ctrl/⌘+Shift+Z）">↷</button>
          </div>
          <div class="ed-tools">
            <button class="ed-tool" data-view="top" title="真上から（マス目に正確に置ける）">⬇ 真上</button>
            <button class="ed-tool" data-view="tilt" title="ゲームの観戦と同じ角度の見下ろし">◣ 斜め</button>
          </div>
          <label class="ed-check"><input type="checkbox" id="ed-fov" checked /> カメラの視野と映る面</label>
          <label class="ed-check"><input type="checkbox" id="ed-npc" /> NPCが歩ける場所</label>
        </div>
        <span class="ed-saved" id="ed-saved"></span>
      </div>
      <div class="ed-body" id="ed-layout">
        <aside class="ed-side ed-left">
          <h3 class="section-title">自作ステージ</h3>
          <div class="ed-list" id="ed-list"></div>
          <div class="ed-list-actions">
            <button class="btn" id="ed-new">＋ 新規</button>
            <button class="btn" id="ed-dup">複製</button>
            <button class="btn" id="ed-export">JSON書き出し</button>
            <button class="btn" id="ed-import">JSON読み込み</button>
            <button class="btn ed-danger" id="ed-delete">削除</button>
            <input type="file" id="ed-file" accept=".json,application/json" hidden />
          </div>
          <p class="lobby-note dim" id="ed-msg">ステージはこのブラウザに自動保存されます。別のPCに渡すときはJSONで書き出してください</p>
        </aside>
        <main class="ed-stage" id="ed-stage">
          <div class="ed-view" id="ed-view"><canvas id="ed-canvas"></canvas></div>
          <p class="ed-hint" id="ed-hint"></p>
        </main>
        <aside class="ed-side ed-right">
          <div class="ed-sec" id="ed-stage-panel"></div>
          <div class="ed-sec" id="ed-sel-panel"></div>
          <div class="ed-sec" id="ed-info-panel"></div>
        </aside>
      </div>
    `;
    parent.appendChild(this.root);
    this.canvas = this.q<HTMLCanvasElement>('#ed-canvas');
    this.ctx = this.canvas.getContext('2d')!;
    this.view = new EditorView(this.q<HTMLDivElement>('#ed-view'), PAD, PAD_TOP);

    this.q<HTMLButtonElement>('#ed-back').onclick = () => this.onExit();
    this.root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => {
      b.onclick = () => this.setMode(b.dataset.mode as Mode);
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => {
      b.onclick = () => this.setViewMode(b.dataset.view as ViewMode);
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => {
      b.onclick = () => this.setTool(b.dataset.tool as Tool);
    });
    this.q<HTMLButtonElement>('#ed-undo').onclick = () => this.undo();
    this.q<HTMLButtonElement>('#ed-redo').onclick = () => this.redo();
    const fov = this.q<HTMLInputElement>('#ed-fov');
    fov.onchange = () => {
      this.showFov = fov.checked;
      this.draw();
    };
    const npc = this.q<HTMLInputElement>('#ed-npc');
    npc.onchange = () => {
      this.showNpc = npc.checked;
      this.draw();
    };
    this.q<HTMLButtonElement>('#ed-new').onclick = () => this.addStage(newStageData(this.freshName()));
    this.q<HTMLButtonElement>('#ed-dup').onclick = () => this.duplicateStage();
    this.q<HTMLButtonElement>('#ed-export').onclick = () => this.exportStage();
    const file = this.q<HTMLInputElement>('#ed-file');
    this.q<HTMLButtonElement>('#ed-import').onclick = () => file.click();
    file.onchange = () => void this.importStage(file);
    this.q<HTMLButtonElement>('#ed-delete').onclick = () => this.deleteStage();

    this.canvas.addEventListener('pointerdown', this.onDown);
    this.canvas.addEventListener('pointermove', this.onMove);
    this.canvas.addEventListener('pointerup', this.onUp);
    this.canvas.addEventListener('pointercancel', this.onCancel);
    this.canvas.addEventListener('pointerleave', this.onLeave);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('resize', this.onResize);

    this.setTool(this.tool);
    this.setViewMode(this.view.viewMode);
    this.setMode(this.mode);
    this.openStage(this.cur);
  }

  private q<T extends HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  // ---- ステージ一覧（新規・複製・書き出し・読み込み・削除） ----

  private freshName(): string {
    for (let n = this.stages.length + 1; ; n++) {
      const name = `ステージ${n}`;
      if (!this.stages.some((s) => s.name === name)) return name;
    }
  }

  /** 編集するステージを切り替える */
  private openStage(stage: CustomStageData): void {
    this.cur = stage;
    this.sel = null;
    this.drag = null;
    this.undoStack = [];
    this.redoStack = [];
    this.disarmDelete();
    this.renderStagePanel();
    this.renderSelPanel();
    this.changed();
  }

  private addStage(stage: CustomStageData): void {
    this.stages.push(stage);
    this.openStage(stage);
  }

  private duplicateStage(): void {
    const copy = JSON.parse(JSON.stringify(this.cur)) as CustomStageData;
    copy.id = newStageId();
    copy.name = `${this.cur.name}のコピー`.slice(0, STAGE_LIMITS.maxName);
    this.addStage(copy);
  }

  private exportStage(): void {
    const blob = new Blob([JSON.stringify(this.cur, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dorobo-stage-${this.cur.name.replace(/[\\/:*?"<>|\s]+/g, '_')}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.message(`「${this.cur.name}」をJSONで書き出しました`);
  }

  private async importStage(input: HTMLInputElement): Promise<void> {
    const f = input.files?.[0];
    input.value = ''; // 同じファイルをもう一度選べるようにする
    if (!f) return;
    let data: CustomStageData | null = null;
    try {
      data = normalizeStageData(JSON.parse(await f.text()));
    } catch {
      // JSONとして読めない
    }
    if (this.disposed) return;
    if (!data) {
      this.message('読み込めませんでした（ステージのJSONではありません）');
      return;
    }
    // 手元のステージを上書きしないよう、常に別のステージとして追加する
    data.id = newStageId();
    this.addStage(data);
    this.message(`「${data.name}」を読み込みました`);
  }

  /** 削除は2回押しで確定（1回目は確認の表示に変わるだけ） */
  private deleteStage(): void {
    const btn = this.q<HTMLButtonElement>('#ed-delete');
    if (!btn.classList.contains('armed')) {
      btn.classList.add('armed');
      btn.textContent = 'もう一度押すと削除';
      this.deleteArmTimer = window.setTimeout(() => this.disarmDelete(), 3000);
      return;
    }
    const name = this.cur.name;
    this.stages.splice(this.stages.indexOf(this.cur), 1);
    if (this.stages.length === 0) this.stages.push(newStageData('ステージ1'));
    this.openStage(this.stages[0]);
    this.message(`「${name}」を削除しました`);
  }

  private disarmDelete(): void {
    window.clearTimeout(this.deleteArmTimer);
    const btn = this.q<HTMLButtonElement>('#ed-delete');
    btn.classList.remove('armed');
    btn.textContent = '削除';
  }

  private message(text: string): void {
    this.q<HTMLParagraphElement>('#ed-msg').textContent = text;
  }

  private renderList(): void {
    const el = this.q<HTMLDivElement>('#ed-list');
    el.innerHTML = this.stages
      .map((s, i) => {
        const bad = validateStage(s).errors.length > 0;
        return `
          <button class="ed-item ${s === this.cur ? 'selected' : ''}" data-i="${i}">
            <span class="ed-item-name">${bad ? '⛔ ' : ''}${esc(s.name)}</span>
            <span class="ed-item-meta">${s.w}×${s.h}マス・カメラ${s.cams.length}台・NPC${s.npcCount}人</span>
          </button>`;
      })
      .join('');
    el.querySelectorAll<HTMLButtonElement>('.ed-item').forEach((b) => {
      b.onclick = () => {
        const stage = this.stages[Number(b.dataset.i)];
        if (stage && stage !== this.cur) this.openStage(stage);
      };
    });
  }

  // ---- 編集の確定・保存・元に戻す ----

  /** 編集が一区切りついたときの共通処理（保存・再描画・集計とチェックの更新） */
  private changed(): void {
    this.save();
    this.layout();
    this.draw();
    this.renderInfoPanel();
    this.renderList();
    this.updateUndoButtons();
  }

  private save(): void {
    const ok = saveStages(this.stages);
    this.q<HTMLSpanElement>('#ed-saved').textContent = ok
      ? '✓ 自動保存済み'
      : '⚠ 保存できません（ブラウザの保存領域が使えません）';
  }

  /** fn でステージを書き換える（元に戻せるよう、変わっていれば履歴に積む） */
  private commit(fn: () => void): void {
    const before = JSON.stringify(this.cur);
    fn();
    if (JSON.stringify(this.cur) !== before) this.pushUndo(before);
    this.changed();
  }

  private pushUndo(before: string): void {
    this.undoStack.push(before);
    if (this.undoStack.length > UNDO_MAX) this.undoStack.shift();
    this.redoStack = [];
    this.updateUndoButtons();
  }

  private updateUndoButtons(): void {
    this.q<HTMLButtonElement>('#ed-undo').disabled = this.undoStack.length === 0;
    this.q<HTMLButtonElement>('#ed-redo').disabled = this.redoStack.length === 0;
  }

  private restore(json: string): void {
    const data = JSON.parse(json) as CustomStageData;
    this.stages[this.stages.indexOf(this.cur)] = data;
    this.cur = data;
    this.sel = null;
    this.drag = null;
    this.renderStagePanel();
    this.renderSelPanel();
    this.changed();
  }

  private undo(): void {
    const json = this.undoStack.pop();
    if (!json) return;
    this.redoStack.push(JSON.stringify(this.cur));
    this.restore(json);
  }

  private redo(): void {
    const json = this.redoStack.pop();
    if (!json) return;
    this.undoStack.push(JSON.stringify(this.cur));
    this.restore(json);
  }

  // ---- 右パネル ----

  /** 文字入力: 打つたびに反映し、確定（フォーカスが外れる・Enter）で履歴に積む */
  private bindText(input: HTMLInputElement, apply: (v: string) => void): void {
    let before = '';
    input.onfocus = () => {
      before = JSON.stringify(this.cur);
    };
    input.oninput = () => {
      apply(input.value);
      this.save();
      this.draw();
      this.renderList();
    };
    input.onchange = () => {
      if (before && JSON.stringify(this.cur) !== before) this.pushUndo(before);
      before = JSON.stringify(this.cur);
      this.changed();
    };
  }

  /** 数値入力: 確定時に範囲へ丸めて反映する */
  private bindNumber(selector: string, lo: number, hi: number, get: () => number, set: (v: number) => void): void {
    const input = this.q<HTMLInputElement>(selector);
    input.onchange = () => {
      const raw = Number(input.value);
      const v = clamp(Math.round(Number.isFinite(raw) ? raw : get()), lo, hi);
      input.value = String(v);
      if (v !== get()) this.commit(() => set(v));
    };
  }

  private renderStagePanel(): void {
    const d = this.cur;
    const L = STAGE_LIMITS;
    this.q<HTMLDivElement>('#ed-stage-panel').innerHTML = `
      <h3 class="section-title">ステージ設定</h3>
      <label class="ed-field"><span>名前</span><input id="ed-name" maxlength="${L.maxName}" value="${esc(d.name)}" /></label>
      <div class="ed-field"><span>広さ <small>壁の内側</small></span>
        <span class="ed-inline">横 <input type="number" id="ed-w" min="${L.minW}" max="${L.maxW}" value="${d.w}" /> × 縦 <input type="number" id="ed-h" min="${L.minH}" max="${L.maxH}" value="${d.h}" /> マス</span>
      </div>
      <label class="ed-field"><span>ダミーNPC</span>
        <span class="ed-inline"><input type="number" id="ed-npcn" min="0" max="${L.maxNpc}" value="${d.npcCount}" /> 人</span>
      </label>
      <label class="ed-field"><span>出口の幅</span>
        <span class="ed-inline"><input type="number" id="ed-exitw" min="${L.minExitW}" max="${L.maxExitW}" value="${d.exit.w}" /> マス</span>
      </label>
    `;
    this.bindText(this.q<HTMLInputElement>('#ed-name'), (v) => {
      this.cur.name = cleanText(v, L.maxName) || '名称未設定';
    });
    this.bindNumber('#ed-w', L.minW, L.maxW, () => this.cur.w, (v) => this.resize(v, this.cur.h));
    this.bindNumber('#ed-h', L.minH, L.maxH, () => this.cur.h, (v) => this.resize(this.cur.w, v));
    this.bindNumber('#ed-npcn', 0, L.maxNpc, () => this.cur.npcCount, (v) => {
      this.cur.npcCount = v;
    });
    this.bindNumber('#ed-exitw', L.minExitW, L.maxExitW, () => this.cur.exit.w, (v) => {
      this.cur.exit.w = v;
      this.cur.exit.x = clamp(this.cur.exit.x, 0, this.cur.w - v);
    });
  }

  /** 広さを変える。左上（奥の壁の左端）を基準に、はみ出した棚は切り落とし、カメラ・出口は内側へ寄せる */
  private resize(w: number, h: number): void {
    const next = normalizeStageData({ ...this.cur, w, h });
    if (!next) return;
    Object.assign(this.cur, next);
    this.sel = null;
    this.renderSelPanel();
  }

  private renderSelPanel(): void {
    const el = this.q<HTMLDivElement>('#ed-sel-panel');
    const d = this.cur;
    const sel = this.sel;
    if (sel?.kind === 'cam' && d.cams[sel.i]) {
      const c = d.cams[sel.i];
      el.innerHTML = `
        <h3 class="section-title">カメラ ${sel.i + 1}</h3>
        <p class="lobby-note dim">位置 (${c.x}, ${c.y}) → 注視点 (${c.ax}, ${c.ay})。本体をドラッグで移動、注視点の○をドラッグで向きを変える。注視点が映像の中心になる</p>
        <button class="btn ed-danger" id="ed-del-sel">このカメラを削除</button>
      `;
      this.q<HTMLButtonElement>('#ed-del-sel').onclick = () => this.deleteSelection();
      return;
    }
    if (sel?.kind === 'exit') {
      el.innerHTML = `
        <h3 class="section-title">出口</h3>
        <p class="lobby-note dim">奥の壁に沿って左右にドラッグで動かせる。幅は「ステージ設定」で変える</p>
      `;
      return;
    }
    const shelf = sel?.kind === 'shelf' ? d.shelves[sel.i] : undefined;
    const tier = shelf ? shelf.tier : this.brushTier;
    const kind = shelf ? kindChoiceOf(shelf) : this.brushKind;
    const prop = kind === 'register' || kind === 'basket';
    const cat = shelf ? (shelf.cat ?? '') : this.brushCat;
    const tierBtn = (i: number, name: string, range: string, swatch: string) => `
      <button class="ed-tier ${tier === i ? 'selected' : ''}" data-tier="${i}">
        <i ${swatch}></i><b>${name}</b><small>${range}</small>
      </button>`;
    el.innerHTML = `
      <h3 class="section-title">${shelf ? `選択中の${prop ? '小物' : '棚'} <small>${shelf.w}×${shelf.h}マス</small>` : '棚ブラシ <small>これから描く棚</small>'}</h3>
      ${
        prop
          ? ''
          : `<div class="ed-tiers">
        ${PRICE_TIERS.map((t, i) => tierBtn(i, t.name, tierRange(i), `style="background:${hex(t.color)}"`)).join('')}
        ${tierBtn(TIER_RANDOM, 'おまかせ', '毎回ランダム', 'class="rnd"')}
      </div>`
      }
      <div class="ed-kinds">
        ${KIND_CHOICES.map((k) => `<button class="ed-kind ${kind === k.id ? 'selected' : ''}" data-kind="${k.id}"><b>${k.name}</b><small>${k.note}</small></button>`).join('')}
      </div>
      ${
        prop
          ? '<p class="lobby-note dim">小物は通れない障害物。商品も盗みスポットも無く、低いのでカメラの視線は通る</p>'
          : `<label class="ed-field"><span>売り場 <small>並ぶ商品と看板の見た目</small></span>
        <select id="ed-cat">
          <option value="">おまかせ（ラベルから決める）</option>
          ${STORE_CATS.map((c) => `<option value="${c.id}" ${cat === c.id ? 'selected' : ''}>${c.name}</option>`).join('')}
        </select></label>`
      }
      ${shelf && !prop ? `<label class="ed-check"><input type="checkbox" id="ed-sign" ${shelf.sign === false ? '' : 'checked'} /> 看板を出す</label>` : ''}
      ${shelf && !prop ? '<p class="lobby-note dim">盗める面は、マップ上で棚の四方に出る ○／× を押して切り替える（× の面には商品もスポットも付かない）</p>' : ''}
      ${
        shelf && !prop
          ? `<label class="ed-field"><span>ラベル <small>マップと看板に表示（省略可）</small></span><input id="ed-label" maxlength="${STAGE_LIMITS.maxLabel}" placeholder="例: 精肉" value="${esc(shelf.label)}" /></label>`
          : ''
      }
      ${shelf ? `<button class="btn ed-danger" id="ed-del-sel">この${prop ? '小物' : '棚'}を削除</button>` : ''}
    `;
    el.querySelectorAll<HTMLButtonElement>('.ed-tier').forEach((b) => {
      b.onclick = () => {
        this.brushTier = Number(b.dataset.tier);
        if (shelf) this.commit(() => (shelf.tier = this.brushTier));
        this.renderSelPanel();
      };
    });
    el.querySelectorAll<HTMLButtonElement>('.ed-kind').forEach((b) => {
      b.onclick = () => {
        this.brushKind = b.dataset.kind as KindChoice;
        if (shelf) this.commit(() => applyKindChoice(shelf, this.brushKind));
        this.renderSelPanel();
      };
    });
    const catSel = el.querySelector<HTMLSelectElement>('#ed-cat');
    if (catSel) {
      catSel.onchange = () => {
        this.brushCat = catSel.value;
        if (shelf) {
          this.commit(() => {
            if (catSel.value) shelf.cat = catSel.value;
            else delete shelf.cat;
          });
        }
      };
    }
    const signBox = el.querySelector<HTMLInputElement>('#ed-sign');
    if (signBox && shelf) {
      signBox.onchange = () => {
        this.commit(() => {
          if (signBox.checked) delete shelf.sign;
          else shelf.sign = false;
        });
      };
    }
    if (shelf) {
      const labelIn = el.querySelector<HTMLInputElement>('#ed-label');
      if (labelIn) {
        this.bindText(labelIn, (v) => {
          shelf.label = cleanText(v, STAGE_LIMITS.maxLabel);
        });
      }
      this.q<HTMLButtonElement>('#ed-del-sel').onclick = () => this.deleteSelection();
    }
  }

  private renderInfoPanel(): void {
    const d = this.cur;
    const check = validateStage(d);
    const shelves = d.shelves.filter((s) => !isProp(s));
    const propCount = d.shelves.length - shelves.length;
    const chips =
      PRICE_TIERS.map(
        (t, i) =>
          `<span class="ed-chip"><i style="background:${hex(t.color)}"></i>${t.name} ${shelves.filter((s) => s.tier === i).length}</span>`,
      ).join('') +
      `<span class="ed-chip"><i class="rnd"></i>おまかせ ${shelves.filter((s) => s.tier < 0).length}</span>`;
    const issues = [
      ...check.errors.map((e) => `<p class="ed-issue err">⛔ ${esc(e)}</p>`),
      ...check.warnings.map((w) => `<p class="ed-issue warn">⚠️ ${esc(w)}</p>`),
    ].join('');
    const blocked = check.errors.length > 0;
    this.q<HTMLDivElement>('#ed-info-panel').innerHTML = `
      <h3 class="section-title">チェックとテスト</h3>
      <p class="ed-stats">棚 <b>${shelves.length}</b>個（盗みスポット <b>${spotCells(d).length}</b>か所）${propCount > 0 ? `・小物 <b>${propCount}</b>個` : ''}・カメラ <b>${d.cams.length}</b>台・NPC <b>${d.npcCount}</b>人</p>
      <div class="ed-chips">${chips}</div>
      ${issues}
      <p class="ed-issue ${blocked ? 'err' : 'ok'}">${
        blocked ? '⛔ の項目を直すと遊べるようになります' : '✅ 遊べます。ルーム作成のステージ選択に出ます'
      }</p>
      <div class="ed-test">
        <button class="ed-play" data-test="mouse" ${blocked ? 'disabled' : ''}>▶ まんびきサイドで歩く</button>
        <button class="ed-play" data-test="cat" ${blocked ? 'disabled' : ''}>▶ 監視サイドで見る</button>
      </div>
      <p class="lobby-note dim">テストプレイは1人用（NPCあり。${CONFIG.roundTimeSec}秒のターンが終わると自動でやり直し）。対戦で使うときは、タイトル → PRESS TO START → 「新たな住所をゲットする！」の くわしい設定 でこのステージを選ぶ</p>
    `;
    this.root.querySelectorAll<HTMLButtonElement>('.ed-play').forEach((b) => {
      b.onclick = () => this.startTest(b.dataset.test as TestRole);
    });
  }

  // ---- ツール・選択 ----

  /** 配置（棚・カメラ）と色（店内モジュールの配色）を切り替える */
  private setMode(mode: Mode): void {
    this.mode = mode;
    this.root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => {
      b.classList.toggle('selected', b.dataset.mode === mode);
    });
    this.q<HTMLDivElement>('#ed-layout').classList.toggle('hidden', mode !== 'layout');
    this.q<HTMLDivElement>('#ed-layout-tools').classList.toggle('hidden', mode !== 'layout');
    if (mode === 'palette') {
      if (this.drag) this.onCancel();
      this.palette ??= new PaletteEditor(this.root);
      this.palette.show();
      return;
    }
    if (!this.palette) return; // 初期化時（まだ何も描いていない）
    this.palette.hide();
    // 料金帯の色が変わっているかもしれないので、色見本の出るパネルも作り直す
    this.renderSelPanel();
    this.renderInfoPanel();
    this.layout();
    this.draw();
  }

  /** 配置ビューの視点（真上 / 斜め）を切り替える */
  private setViewMode(mode: ViewMode): void {
    this.view.setViewMode(mode);
    this.root.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => {
      b.classList.toggle('selected', b.dataset.view === mode);
    });
    this.draw();
  }

  private setTool(tool: Tool): void {
    this.tool = tool;
    this.root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => {
      b.classList.toggle('selected', b.dataset.tool === tool);
    });
    this.updateHint();
    this.updateCursor();
  }

  private deleteSelection(): void {
    const sel = this.sel;
    if (!sel || (sel.kind !== 'shelf' && sel.kind !== 'cam')) return;
    this.sel = null;
    this.commit(() => {
      if (sel.kind === 'shelf') this.cur.shelves.splice(sel.i, 1);
      else this.cur.cams.splice(sel.i, 1);
    });
    this.renderSelPanel();
  }

  /** 棚を選択したら、ブラシもその棚の料金帯・高さに合わせる（続けて同じ棚を描けるように） */
  private select(sel: Sel | null): void {
    this.sel = sel;
    const shelf = sel?.kind === 'shelf' ? this.cur.shelves[sel.i] : undefined;
    if (shelf) {
      this.brushKind = kindChoiceOf(shelf);
      if (!isProp(shelf)) {
        this.brushTier = shelf.tier;
        this.brushCat = shelf.cat ?? '';
      }
    }
  }

  // ---- 座標と当たり判定（マス単位） ----

  /** ポインタの下の床の点（マス座標）と、その下に見えている棚 */
  private toCell(e: PointerEvent): Pt {
    const r = this.canvas.getBoundingClientRect();
    const px = e.clientX - r.left;
    const py = e.clientY - r.top;
    // 床に当たらない（地平線より上）ときは、どこにも当たらない遠くの点にする
    const p = this.view.floorPoint(px, py) ?? { x: -1e6, y: -1e6 };
    return { x: p.x, y: p.y, shelf: this.view.pickShelf(px, py, this.cur) };
  }

  /** 点が乗っているマス（範囲内に丸める） */
  private cellOf(g: Pt): Pt {
    return {
      x: clamp(Math.floor(g.x), 0, this.cur.w - 1),
      y: clamp(Math.floor(g.y), 0, this.cur.h - 1),
    };
  }

  private inside(g: Pt, margin = 0): boolean {
    return g.x >= -margin && g.x <= this.cur.w + margin && g.y >= -margin && g.y <= this.cur.h + margin;
  }

  /** カメラの位置・注視点に使う点（0.5マス刻み、範囲内） */
  private camPoint(g: Pt): Pt {
    return { x: clamp(snapHalf(g.x), 0, this.cur.w), y: clamp(snapHalf(g.y), 0, this.cur.h) };
  }

  /** 他の棚と重なるか（except は自分自身） */
  private overlaps(r: CellRect, except: number): boolean {
    return this.cur.shelves.some(
      (s, i) => i !== except && r.x < s.x + s.w && r.x + r.w > s.x && r.y < s.y + s.h && r.y + r.h > s.y,
    );
  }

  private shelfAt(g: Pt): number {
    if (g.shelf !== undefined) return g.shelf;
    return this.cur.shelves.findIndex((s) => g.x >= s.x && g.x < s.x + s.w && g.y >= s.y && g.y < s.y + s.h);
  }

  private camAt(g: Pt): number {
    let best = -1;
    let bestD = Math.max(0.55, 11 / this.cell);
    this.cur.cams.forEach((c, i) => {
      const dist = Math.hypot(g.x - c.x, g.y - c.y);
      if (dist < bestD) {
        bestD = dist;
        best = i;
      }
    });
    return best;
  }

  /** 選択中の棚の四方に出す「盗める面」切り替えボタンの中心と半径（マス座標）。各辺の中央の少し外側 */
  private sideButton(s: CustomShelf, side: Side): { x: number; y: number; r: number } {
    const r = Math.max(0.32, 9 / this.cell);
    const off = r + Math.max(0.12, 3 / this.cell);
    if (side === 'n') return { x: s.x + s.w / 2, y: s.y - off, r };
    if (side === 's') return { x: s.x + s.w / 2, y: s.y + s.h + off, r };
    if (side === 'w') return { x: s.x - off, y: s.y + s.h / 2, r };
    return { x: s.x + s.w + off, y: s.y + s.h / 2, r };
  }

  /** ポインタの下にある、いまのツールでつかめるもの（選択ツールは全部、棚・カメラのツールは同じ種類だけ） */
  private grabAt(g: Pt): Grab | null {
    const d = this.cur;
    const sel = this.sel;
    const canCam = this.tool === 'select' || this.tool === 'cam';
    const canShelf = this.tool === 'select' || this.tool === 'shelf';
    if (canCam) {
      if (sel?.kind === 'cam' && d.cams[sel.i]) {
        const c = d.cams[sel.i];
        if (Math.hypot(g.x - c.ax, g.y - c.ay) < Math.max(0.45, 9 / this.cell)) return { kind: 'aim', i: sel.i };
      }
      const ci = this.camAt(g);
      if (ci >= 0) return { kind: 'cam', i: ci };
    }
    if (canShelf) {
      if (sel?.kind === 'shelf' && d.shelves[sel.i]) {
        const s = d.shelves[sel.i];
        for (const side of isProp(s) ? [] : SIDES) {
          const p = this.sideButton(s, side);
          if (Math.hypot(g.x - p.x, g.y - p.y) < p.r) return { kind: 'side', i: sel.i, side };
        }
        const tol = Math.max(0.35, 7 / this.cell);
        // [ハンドルの位置, 動かない側（対角）のマス]
        const corners: [number, number, number, number][] = [
          [s.x, s.y, s.x + s.w - 1, s.y + s.h - 1],
          [s.x + s.w, s.y, s.x, s.y + s.h - 1],
          [s.x, s.y + s.h, s.x + s.w - 1, s.y],
          [s.x + s.w, s.y + s.h, s.x, s.y],
        ];
        for (const [hx, hy, fx, fy] of corners) {
          if (Math.abs(g.x - hx) < tol && Math.abs(g.y - hy) < tol) return { kind: 'handle', i: sel.i, fx, fy };
        }
      }
      const shi = this.shelfAt(g);
      if (shi >= 0) return { kind: 'shelf', i: shi };
    }
    if (this.tool === 'select' && g.y >= -PAD_TOP && g.y < 0.2 && g.x >= d.exit.x && g.x <= d.exit.x + d.exit.w) {
      return { kind: 'exit' };
    }
    return null;
  }

  private eraseAt(g: Pt): void {
    const d = this.cur;
    const ci = this.camAt(g);
    if (ci >= 0) {
      d.cams.splice(ci, 1);
      this.sel = null;
      return;
    }
    const si = this.shelfAt(g);
    if (si >= 0) {
      d.shelves.splice(si, 1);
      this.sel = null;
    }
  }

  // ---- ポインタ操作 ----

  private onDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    // 入力欄にフォーカスが残っていると Delete などのキー操作が効かないので外す
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    this.canvas.setPointerCapture(e.pointerId);
    const d = this.cur;
    const g = this.toCell(e);
    const cell = this.cellOf(g);
    const before = JSON.stringify(d);
    if (this.tool === 'erase') {
      this.drag = { kind: 'erase', before };
      this.eraseAt(g);
    } else {
      const grab = this.grabAt(g);
      if (grab?.kind === 'side') {
        // 盗める面のオン／オフ（ドラッグにはしない）
        const shelf = d.shelves[grab.i];
        const side = grab.side;
        this.commit(() => {
          const off = SIDES.filter((x) => (x === side ? !shelf.off?.includes(x) : shelf.off?.includes(x)));
          if (off.length > 0) shelf.off = off;
          else delete shelf.off;
        });
      } else if (grab?.kind === 'aim') {
        this.drag = { kind: 'aim-cam', i: grab.i, before };
      } else if (grab?.kind === 'cam') {
        const c = d.cams[grab.i];
        this.select({ kind: 'cam', i: grab.i });
        this.drag = { kind: 'move-cam', i: grab.i, dx: g.x - c.x, dy: g.y - c.y, before };
      } else if (grab?.kind === 'handle') {
        this.drag = { kind: 'resize-shelf', i: grab.i, fx: grab.fx, fy: grab.fy, before };
      } else if (grab?.kind === 'shelf') {
        const s = d.shelves[grab.i];
        this.select({ kind: 'shelf', i: grab.i });
        this.drag = { kind: 'move-shelf', i: grab.i, dx: cell.x - s.x, dy: cell.y - s.y, before };
      } else if (grab?.kind === 'exit') {
        this.select({ kind: 'exit' });
        this.drag = { kind: 'exit', dx: g.x - d.exit.x, before };
      } else if (this.tool === 'shelf' && this.inside(g)) {
        this.select(null);
        this.drag = { kind: 'new-shelf', x0: cell.x, y0: cell.y, x1: cell.x, y1: cell.y, before };
      } else if (this.tool === 'cam' && this.inside(g, 0.4)) {
        this.select(null);
        const p = this.camPoint(g);
        this.drag = { kind: 'new-cam', cam: { x: p.x, y: p.y, ax: p.x, ay: p.y }, before };
      } else {
        this.select(null);
      }
    }
    this.renderSelPanel();
    this.draw();
  };

  private onMove = (e: PointerEvent): void => {
    const g = this.toCell(e);
    this.hover = g;
    this.updateHint();
    const drag = this.drag;
    if (!drag) {
      this.updateCursor();
      return;
    }
    const d = this.cur;
    const cell = this.cellOf(g);
    switch (drag.kind) {
      case 'new-shelf':
        drag.x1 = cell.x;
        drag.y1 = cell.y;
        break;
      case 'move-shelf': {
        // 他の棚と重なる位置には動かさない（直前の位置で止まる）
        const s = d.shelves[drag.i];
        const r = {
          x: clamp(cell.x - drag.dx, 0, d.w - s.w),
          y: clamp(cell.y - drag.dy, 0, d.h - s.h),
          w: s.w,
          h: s.h,
        };
        if (!this.overlaps(r, drag.i)) Object.assign(s, r);
        break;
      }
      case 'resize-shelf': {
        const r = {
          x: Math.min(drag.fx, cell.x),
          y: Math.min(drag.fy, cell.y),
          w: Math.abs(cell.x - drag.fx) + 1,
          h: Math.abs(cell.y - drag.fy) + 1,
        };
        if (!this.overlaps(r, drag.i)) Object.assign(d.shelves[drag.i], r);
        break;
      }
      case 'new-cam': {
        const p = this.camPoint(g);
        drag.cam.ax = p.x;
        drag.cam.ay = p.y;
        break;
      }
      case 'move-cam': {
        // 向き（位置→注視点）を保ったまま動かす
        const c = d.cams[drag.i];
        const p = this.camPoint({ x: g.x - drag.dx, y: g.y - drag.dy });
        const a = this.camPoint({ x: c.ax + p.x - c.x, y: c.ay + p.y - c.y });
        if (a.x !== p.x || a.y !== p.y) Object.assign(c, { x: p.x, y: p.y, ax: a.x, ay: a.y });
        break;
      }
      case 'aim-cam': {
        const c = d.cams[drag.i];
        const p = this.camPoint(g);
        if (p.x !== c.x || p.y !== c.y) Object.assign(c, { ax: p.x, ay: p.y });
        break;
      }
      case 'exit':
        d.exit.x = clamp(Math.round(g.x - drag.dx), 0, d.w - d.exit.w);
        break;
      case 'erase':
        this.eraseAt(g);
        break;
    }
    this.draw();
  };

  private onUp = (): void => {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    const d = this.cur;
    if (drag.kind === 'new-shelf') {
      const r = this.dragRect(drag);
      if (!this.overlaps(r, -1)) {
        // 描いた棚は選択しない（続けて料金帯を選び直して次の棚を描けるように、右パネルはブラシのままにする）
        const shelf: CustomShelf = { ...r, tier: this.brushTier, low: false, label: '' };
        applyKindChoice(shelf, this.brushKind);
        if (this.brushCat && !isProp(shelf)) shelf.cat = this.brushCat;
        d.shelves.push(shelf);
      }
    } else if (drag.kind === 'new-cam') {
      const c = drag.cam;
      if (Math.hypot(c.ax - c.x, c.ay - c.y) < 1) {
        // クリックだけで置いたときは店の中央へ向ける
        let vx = d.w / 2 - c.x;
        let vy = d.h / 2 - c.y;
        const len = Math.hypot(vx, vy);
        if (len < 0.5) {
          vx = 0;
          vy = 1;
        } else {
          vx /= len;
          vy /= len;
        }
        const a = this.camPoint({ x: c.x + vx * 6, y: c.y + vy * 6 });
        c.ax = a.x;
        c.ay = a.y;
      }
      d.cams.push(c);
      this.select({ kind: 'cam', i: d.cams.length - 1 });
    }
    if (JSON.stringify(d) !== drag.before) this.pushUndo(drag.before);
    this.renderSelPanel();
    this.changed();
  };

  /** ドラッグの取り消し（Esc・ポインタのキャンセル）。開始時点に戻す */
  private onCancel = (): void => {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    this.restoreSilently(drag.before);
  };

  private restoreSilently(json: string): void {
    const data = JSON.parse(json) as CustomStageData;
    this.stages[this.stages.indexOf(this.cur)] = data;
    this.cur = data;
    this.sel = null;
    this.renderSelPanel();
    this.changed();
  }

  private onLeave = (): void => {
    this.hover = null;
    this.updateHint();
  };

  private dragRect(drag: { x0: number; y0: number; x1: number; y1: number }): CellRect {
    return {
      x: Math.min(drag.x0, drag.x1),
      y: Math.min(drag.y0, drag.y1),
      w: Math.abs(drag.x1 - drag.x0) + 1,
      h: Math.abs(drag.y1 - drag.y0) + 1,
    };
  }

  private updateCursor(): void {
    let cursor = 'default';
    const g = this.hover;
    if (g) {
      const grab = this.tool === 'erase' ? null : this.grabAt(g);
      if (grab?.kind === 'handle') cursor = 'nwse-resize';
      else if (grab?.kind === 'side') cursor = 'pointer';
      else if (grab?.kind === 'exit') cursor = 'ew-resize';
      else if (grab) cursor = 'move';
      else if (this.tool === 'shelf' || this.tool === 'cam') cursor = 'crosshair';
      else if (this.tool === 'erase') cursor = 'pointer';
    }
    this.canvas.style.cursor = cursor;
  }

  private updateHint(): void {
    const g = this.hover;
    const pos = g && this.inside(g) ? `（左から${this.cellOf(g).x + 1}・奥から${this.cellOf(g).y + 1}マス目）` : '';
    this.q<HTMLParagraphElement>('#ed-hint').textContent = `${TOOL_HINTS[this.tool]}${pos}`;
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.testPlay || this.mode !== 'layout') return;
    const t = e.target;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
    if ((e.metaKey || e.ctrlKey) && e.code === 'KeyZ') {
      e.preventDefault();
      if (this.drag) return;
      if (e.shiftKey) this.redo();
      else this.undo();
    } else if (e.code === 'Delete' || e.code === 'Backspace') {
      if (!this.drag) this.deleteSelection();
    } else if (e.code === 'Escape') {
      if (this.drag) {
        this.onCancel();
      } else if (this.sel) {
        this.select(null);
        this.renderSelPanel();
        this.draw();
      }
    }
  };

  private onResize = (): void => {
    if (this.testPlay || this.mode !== 'layout') return;
    this.layout();
    this.draw();
  };

  // ---- 描画 ----

  /** 表示領域いっぱいに 3D ビューと操作用のキャンバスを広げる */
  private layout(): void {
    const host = this.q<HTMLElement>('#ed-stage');
    const w = host.clientWidth - 16;
    const h = host.clientHeight - 64; // ヒント行の分
    if (w < 40 || h < 40) return; // 非表示のとき
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    const box = this.q<HTMLDivElement>('#ed-view');
    box.style.width = `${w}px`;
    box.style.height = `${h}px`;
    this.view.setSize(w, h);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
  }

  private draw(): void {
    if (this.disposed) return;
    const d = this.cur;
    const ctx = this.ctx;
    const drag = this.drag;
    const sel = this.sel;

    // ---- 3D（店内・カメラの視野・カメラに映る盗める面）。置いている途中のカメラも含める ----
    const cams = drag?.kind === 'new-cam' ? [...d.cams, drag.cam] : d.cams;
    // 店内の作り直しは重いので、ドラッグ中は間引く（見送った分は少し後で描き直す）
    const allowStore = !drag || performance.now() - this.view.storeBuiltAt > STORE_REBUILD_MS;
    const pending = this.view.sync(d, cams, this.showFov, allowStore);
    window.clearTimeout(this.redrawTimer);
    if (pending) this.redrawTimer = window.setTimeout(() => this.draw(), STORE_REBUILD_MS);
    this.view.render();
    this.cell = this.view.pxPerCell(d);

    // ---- 操作用の表示（2D）。マス座標 (x, y)・高さ h の点を、3D と同じカメラで画面に写して描く ----
    const c = this.cell;
    const P = (x: number, y: number, h = 0) => this.view.project(x, y, h);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.lineJoin = 'round';
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const path = (pts: { x: number; y: number }[], close = true) => {
      ctx.beginPath();
      pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      if (close) ctx.closePath();
    };
    /** マス座標の矩形（高さ h）の四隅 */
    const quad = (x0: number, y0: number, x1: number, y1: number, h = 0) => [P(x0, y0, h), P(x1, y0, h), P(x1, y1, h), P(x0, y1, h)];
    /** 文字。3D の上でも読めるよう、halo を渡すと縁取りを付ける */
    const label = (text: string, x: number, y: number, px: number, color: string, halo?: string, maxW?: number) => {
      ctx.font = `bold ${px}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (halo) {
        ctx.strokeStyle = halo;
        ctx.lineWidth = 3;
        ctx.strokeText(text, x, y, maxW);
      }
      ctx.fillStyle = color;
      ctx.fillText(text, x, y, maxW);
    };
    const dot = (p: { x: number; y: number }, r: number) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    };
    const DARK = '#1c1c22';
    const HALO = 'rgba(16, 19, 26, 0.85)';

    // NPCが歩ける格子点
    if (this.showNpc) {
      const nodes = npcNodes(d);
      const stride = d.w + 1;
      ctx.fillStyle = 'rgba(20, 150, 255, 0.85)';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      ctx.lineWidth = 1;
      for (let j = 1; j < d.h; j++) {
        for (let i = 1; i < d.w; i++) {
          if (!nodes.walk[j * stride + i]) continue;
          dot(P(i, j), Math.max(1.5, c * 0.1));
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // 棚の天面に重ねる表示（盗めない面の帯・ラベル・おまかせの「?」・小物の名前）
    const fontPx = clamp(Math.round(c * 0.55), 8, 13);
    const topView = this.view.viewMode === 'top';
    d.shelves.forEach((s) => {
      const top = shelfHeight(s);
      const prop = isProp(s);
      // 盗めない面は、その辺に沿って暗い帯を引く
      const band = 0.2;
      ctx.fillStyle = 'rgba(16, 19, 26, 0.82)';
      for (const side of s.off ?? []) {
        if (side === 'n') path(quad(s.x, s.y, s.x + s.w, s.y + band, top));
        else if (side === 's') path(quad(s.x, s.y + s.h - band, s.x + s.w, s.y + s.h, top));
        else if (side === 'w') path(quad(s.x, s.y, s.x + band, s.y + s.h, top));
        else path(quad(s.x + s.w - band, s.y, s.x + s.w, s.y + s.h, top));
        ctx.fill();
      }
      const text = prop ? PROP_NAMES[s.kind ?? ''] : s.label || (s.tier < 0 ? '?' : '');
      if (!text) return;
      const p = P(s.x + s.w / 2, s.y + s.h / 2, top);
      if (s.w >= s.h || !topView) {
        label(text, p.x, p.y, fontPx, '#fff', HALO, topView ? s.w * c - 2 : undefined);
      } else {
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(-Math.PI / 2);
        label(text, 0, 0, fontPx, '#fff', HALO, s.h * c - 2);
        ctx.restore();
      }
    });

    // 盗みスポット（棚の前の、ネズミが盗める位置）
    for (const p of spotCells(d)) {
      dot(P(p.x, p.y), Math.max(2, c * 0.13));
      ctx.fillStyle = '#ffb300';
      ctx.fill();
      ctx.strokeStyle = DARK;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // 出口（奥の壁の隙間）
    const exitColor = sel?.kind === 'exit' ? '#7be07f' : '#43a047';
    ctx.strokeStyle = exitColor;
    ctx.lineWidth = sel?.kind === 'exit' ? 6 : 4;
    path([P(d.exit.x, -WALL_T / 2), P(d.exit.x + d.exit.w, -WALL_T / 2)], false);
    ctx.stroke();
    const exitLabel = P(d.exit.x + d.exit.w / 2, -WALL_T - 0.55);
    label('出口', exitLabel.x, exitLabel.y, 12, exitColor, HALO);

    // 5マスごとの目盛り
    for (let x = 5; x < d.w; x += 5) {
      const p = P(x, d.h + WALL_T + 0.3);
      label(String(x), p.x, p.y, 10, '#fff', HALO);
    }
    for (let y = 5; y < d.h; y += 5) {
      const p = P(-WALL_T - 0.3, y);
      label(String(y), p.x, p.y, 10, '#fff', HALO);
    }

    // 選択中の棚の枠（足元と天面）と、大きさを変えるハンドル
    if (sel?.kind === 'shelf' && d.shelves[sel.i]) {
      const s = d.shelves[sel.i];
      const top = shelfHeight(s);
      const corners: [number, number][] = [
        [s.x, s.y],
        [s.x + s.w, s.y],
        [s.x, s.y + s.h],
        [s.x + s.w, s.y + s.h],
      ];
      ctx.strokeStyle = '#ffb300';
      ctx.lineWidth = 2;
      path(quad(s.x, s.y, s.x + s.w, s.y + s.h, top));
      ctx.stroke();
      path(quad(s.x, s.y, s.x + s.w, s.y + s.h));
      ctx.stroke();
      for (const [hx, hy] of corners) {
        path([P(hx, hy), P(hx, hy, top)], false);
        ctx.stroke();
      }
      for (const [hx, hy] of corners) {
        const p = P(hx, hy);
        ctx.fillStyle = '#fff';
        ctx.fillRect(p.x - 4, p.y - 4, 8, 8);
        ctx.strokeStyle = DARK;
        ctx.lineWidth = 1;
        ctx.strokeRect(p.x - 4, p.y - 4, 8, 8);
      }
      // 四方の「盗める面」切り替えボタン（○ = 盗める / × = 盗めない）
      for (const side of isProp(s) ? [] : SIDES) {
        const b = this.sideButton(s, side);
        const on = !s.off?.includes(side);
        const p = P(b.x, b.y);
        const r = b.r * c;
        dot(p, r);
        ctx.fillStyle = on ? '#ffb300' : DARK;
        ctx.fill();
        ctx.strokeStyle = on ? DARK : '#9aa3b2';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineWidth = 2;
        ctx.beginPath();
        if (on) {
          ctx.arc(p.x, p.y, r * 0.45, 0, Math.PI * 2);
        } else {
          const k = r * 0.4;
          ctx.moveTo(p.x - k, p.y - k);
          ctx.lineTo(p.x + k, p.y + k);
          ctx.moveTo(p.x + k, p.y - k);
          ctx.lineTo(p.x - k, p.y + k);
        }
        ctx.stroke();
      }
    }

    // 描いている途中の棚
    if (drag?.kind === 'new-shelf') {
      const r = this.dragRect(drag);
      const bad = this.overlaps(r, -1);
      const brushProp = this.brushKind === 'register' || this.brushKind === 'basket';
      path(quad(r.x, r.y, r.x + r.w, r.y + r.h));
      ctx.globalAlpha = 0.6;
      ctx.fillStyle = brushProp ? '#4d5564' : this.brushTier >= 0 ? hex(PRICE_TIERS[this.brushTier].color) : '#8f96a3';
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = bad ? '#ff5252' : '#ffb300';
      ctx.lineWidth = 2;
      ctx.stroke();
      const p = P(r.x + r.w / 2, r.y + r.h / 2);
      label(bad ? '重なっています' : `${r.w}×${r.h}`, p.x, p.y, 12, bad ? '#ff8d80' : '#fff', HALO);
    }

    // カメラの印（足元の位置）・番号・向き。選択中（と置いている途中）は注視点までの線とハンドルを出す
    const camR = clamp(c * 0.42, 7, 13);
    cams.forEach((cam, i) => {
      const on = (sel?.kind === 'cam' && sel.i === i) || i >= d.cams.length;
      const p = P(cam.x, cam.y);
      const len = Math.hypot(cam.ax - cam.x, cam.ay - cam.y);
      if (on && len > 0) {
        const a = P(cam.ax, cam.ay);
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = '#ffb300';
        ctx.lineWidth = 1.5;
        path([p, a], false);
        ctx.stroke();
        ctx.setLineDash([]);
        dot(a, 6);
        ctx.fillStyle = '#fff';
        ctx.fill();
        ctx.strokeStyle = '#ffb300';
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (len > 0) {
        // 向きを示す短い線（床の上で 1 マス強）
        const k = (camR / c + 0.45) / len;
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        path([p, P(cam.x + (cam.ax - cam.x) * k, cam.y + (cam.ay - cam.y) * k)], false);
        ctx.stroke();
      }
      dot(p, camR);
      ctx.fillStyle = '#d32f2f';
      ctx.fill();
      ctx.strokeStyle = on ? '#ffb300' : '#fff';
      ctx.lineWidth = on ? 3 : 1.5;
      ctx.stroke();
      label(String(i + 1), p.x, p.y, clamp(Math.round(camR * 1.1), 8, 13), '#fff');
    });
  }

  // ---- テストプレイ ----

  private startTest(role: TestRole): void {
    if (this.testPlay || validateStage(this.cur).errors.length > 0) return;
    this.root.classList.add('hidden');
    this.testPlay = new TestPlay(this.parent, this.cur, role, () => this.endTest());
  }

  private endTest(): void {
    this.testPlay?.dispose();
    this.testPlay = null;
    this.root.classList.remove('hidden');
    this.layout();
    this.draw();
  }

  /** リソース解放（テストプレイ中のゲーム・3D ビュー・色の調整ビュー・イベントリスナ・タイマー・DOM） */
  dispose(): void {
    this.disposed = true;
    this.testPlay?.dispose();
    this.testPlay = null;
    this.palette?.dispose();
    this.palette = null;
    this.view.dispose();
    window.clearTimeout(this.deleteArmTimer);
    window.clearTimeout(this.redrawTimer);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('resize', this.onResize);
    this.root.remove();
  }
}
