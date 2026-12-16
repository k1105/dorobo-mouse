import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PRICE_TIERS } from '../config';
import { normalizeStageData, toStageDef } from '../game/customStage';
import { disposeObject } from '../game/game';
import {
  differsFromBundled,
  ENV_SLOTS,
  envColor,
  envKey,
  exportPalette,
  isOverridden,
  normalizePalette,
  paletteVersion,
  replacePalette,
  resetToBundled,
  setEnvColor,
  setSolidColor,
  setTexShift,
  setTierColor,
  solidColor,
  solidKey,
  texShift,
  tierBaseColor,
  tierKey,
  type TexShift,
} from '../game/modulePalette';
import { allStoreModules, moduleObject, type StoreModule } from '../game/storeModules';
import { buildWorld } from '../game/world';
import { describeModule, moduleGroupOrder } from './moduleCatalog';

/**
 * ステージエディタの「色」。店内モジュールごとのカラーパレット（そのモジュールが使っている色）を一覧に出し、
 * 1 つ選ぶと、その色を HSL（色相・彩度・明度）で調整するビューになる。中央は選んだモジュールの 3D プレビュー。
 * 料金帯の色と、コードで作っている部分（棚の芯・背板・壁・床）の色もここで変える。
 * 配色はゲーム全体で共通（modulePalette.ts）。変更はその場でこのブラウザに保存される
 */

/** 調整できる色 1 つ分（画面上の 1 ブロック） */
type UiSlot =
  | {
      kind: 'color';
      label: string;
      note: string;
      key: string;
      /** 元の色 */
      base: number;
      get: () => number;
      set: (c: number | null) => boolean;
    }
  | {
      kind: 'tex';
      label: string;
      note: string;
      key: string;
      get: () => TexShift;
      set: (t: TexShift | null) => boolean;
    }
  /** 料金帯の色で塗られる部分（モジュールごとには変えられない） */
  | { kind: 'tierRef' };

interface Entry {
  id: string;
  name: string;
  /** 一覧の小さい文字（モジュール ID など） */
  sub: string;
  group: string;
  mod?: StoreModule;
  slots: UiSlot[];
}

const TIERS_ID = '@tiers';
const ENV_ID = '@env';

/** 料金帯・コード製の部分の色を見るための見本の店（全部の料金帯の棚・壁面ケース・平台が入る） */
const SAMPLE_STAGE = normalizeStageData({
  w: 14,
  h: 10,
  shelves: [
    { x: 3, y: 0, w: 8, h: 1, tier: 3, low: false, label: '', kind: 'wall' },
    { x: 2, y: 3, w: 4, h: 1, tier: 0, low: false, label: '', kind: 'gondola' },
    { x: 8, y: 3, w: 4, h: 1, tier: 1, low: false, label: '', kind: 'gondola', off: ['s'] },
    { x: 2, y: 6, w: 3, h: 2, tier: 2, low: true, label: '' },
    { x: 8, y: 6, w: 4, h: 1, tier: 3, low: false, label: '', kind: 'gondola' },
  ],
  cams: [],
  exit: { x: 0, w: 2 },
  npcCount: 0,
})!;

const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;

/** 「料金帯の色で塗られる部分」の見本（いまの料金帯の色を横に並べた縞） */
function tierStripes(): string {
  const n = PRICE_TIERS.length;
  return `background:linear-gradient(90deg,${PRICE_TIERS.map((t, i) => `${hex(t.color)} ${(i * 100) / n}% ${((i + 1) * 100) / n}%`).join(',')})`;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** sRGB の 0xRRGGBB → HSL（h: 0〜360, s・l: 0〜100） */
function toHsl(c: number): { h: number; s: number; l: number } {
  const r = ((c >> 16) & 255) / 255;
  const g = ((c >> 8) & 255) / 255;
  const b = (c & 255) / 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  const d = mx - mn;
  let h = 0;
  let s = 0;
  if (d > 1e-9) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (mx === r) h = ((g - b) / d + 6) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
}

function fromHsl(h: number, s: number, l: number): number {
  const sat = s / 100;
  const li = l / 100;
  const a = sat * Math.min(li, 1 - li);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round((li - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255);
  };
  return (f(0) << 16) | (f(8) << 8) | f(4);
}

export class PaletteEditor {
  private root: HTMLDivElement;
  private entries: Entry[] = [];
  private sel: Entry;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(40, 1, 0.02, 300);
  private controls: OrbitControls;
  /** プレビュー用に作って、作り直すときに破棄するもの（料金帯パーツ用に複製したマテリアル） */
  private owned: { dispose(): void }[] = [];
  /** 見本の店を出しているとき、それを作った時点の配色の番号（変わったら作り直す） */
  private sampleVersion = -1;
  /** いまプレビューに出しているのが見本の店か（破棄のしかたが違う） */
  private showingSample = false;
  private raf = 0;
  private running = false;
  private resetArmTimer = 0;
  private disposed = false;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'ed-body pal-body hidden';
    this.root.innerHTML = `
      <aside class="ed-side ed-left">
        <h3 class="section-title">モジュールの色 <small>選ぶと右で調整</small></h3>
        <div class="pal-list" id="pal-list"></div>
      </aside>
      <main class="pal-stage">
        <div class="pal-view" id="pal-view"></div>
        <p class="ed-hint">ドラッグで回転・右ドラッグで移動・ホイールで拡大。色はゲーム全体で共通（どのステージにも同じ色が出る）</p>
      </main>
      <aside class="ed-side ed-right">
        <div class="ed-sec" id="pal-edit"></div>
        <div class="ed-sec">
          <h3 class="section-title">保存と共有</h3>
          <p class="ed-issue" id="pal-status"></p>
          <div class="ed-list-actions">
            <button class="btn" id="pal-export">JSON書き出し</button>
            <button class="btn" id="pal-import">JSON読み込み</button>
            <button class="btn ed-danger" id="pal-reset">同梱の配色に戻す</button>
            <input type="file" id="pal-file" accept=".json,application/json" hidden />
          </div>
          <p class="lobby-note dim" id="pal-msg">変更はこのブラウザに自動保存され、このブラウザでの試合にも出る。全員に反映するには、書き出した module_palette.json で src/assets/module_palette.json を差し替える</p>
        </div>
      </aside>
    `;
    parent.appendChild(this.root);

    this.buildEntries();
    this.sel = this.entries[0];

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.q<HTMLDivElement>('#pal-view').appendChild(this.renderer.domElement);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.02;
    this.controls.minDistance = 0.2;
    this.controls.maxDistance = 80;

    this.q<HTMLButtonElement>('#pal-export').onclick = () => this.exportFile();
    const file = this.q<HTMLInputElement>('#pal-file');
    this.q<HTMLButtonElement>('#pal-import').onclick = () => file.click();
    file.onchange = () => void this.importFile(file);
    this.q<HTMLButtonElement>('#pal-reset').onclick = () => this.resetAll();

    this.renderList();
    this.select(this.sel);
  }

  private q<T extends HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  // ---- 一覧 ----

  private buildEntries(): void {
    this.entries = [
      {
        id: TIERS_ID,
        name: '料金帯の色',
        sub: '金・銀・銅・水色（天板・看板・マップ）',
        group: '共通',
        slots: PRICE_TIERS.map((t, i): UiSlot => ({
          kind: 'color',
          label: t.name,
          note: `料金帯 ${i + 1}`,
          key: tierKey(i),
          base: tierBaseColor(i),
          get: () => PRICE_TIERS[i].color,
          set: (c) => setTierColor(i, c),
        })),
      },
      {
        id: ENV_ID,
        name: '壁・床・棚の芯',
        sub: 'モジュール以外（コードで作っている部分）',
        group: '共通',
        slots: ENV_SLOTS.map((e): UiSlot => ({
          kind: 'color',
          label: e.name,
          note: '',
          key: envKey(e.id),
          base: e.base,
          get: () => envColor(e.id),
          set: (c) => setEnvColor(e.id, c),
        })),
      },
    ];
    const order = moduleGroupOrder();
    const mods = allStoreModules()
      .filter((m) => !m.id.startsWith('_'))
      .map((mod) => ({ mod, ...describeModule(mod.id) }))
      .sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
    for (const { mod, name, group } of mods) {
      this.entries.push({
        id: mod.id,
        name,
        sub: mod.id,
        group,
        mod,
        slots: mod.slots.map((s): UiSlot => {
          if (s.kind === 'solid') {
            return {
              kind: 'color',
              label: s.name,
              note: '単色',
              key: solidKey(mod.id, s.name),
              base: s.base,
              get: () => solidColor(mod.id, s.name, s.base),
              set: (c) => setSolidColor(mod.id, s.name, c),
            };
          }
          if (s.kind === 'tex') {
            return {
              kind: 'tex',
              label: s.name,
              note: 'テクスチャ',
              key: solidKey(mod.id, s.name),
              get: () => texShift(mod.id, s.name),
              set: (t) => setTexShift(mod.id, s.name, t),
            };
          }
          return { kind: 'tierRef' };
        }),
      });
    }
  }

  /** 一覧の 1 行に出すパレット（そのモジュールが使っている色の見本） */
  private swatches(e: Entry): string {
    return e.slots
      .map((s) => {
        if (s.kind === 'color') return `<i style="background:${hex(s.get())}" title="${esc(s.label)}"></i>`;
        if (s.kind === 'tex') return `<i class="tex" title="${esc(s.label)}（テクスチャ）">T</i>`;
        return `<i style="${tierStripes()}" title="料金帯の色"></i>`;
      })
      .join('');
  }

  private changedMark(e: Entry): string {
    return e.slots.some((s) => s.kind !== 'tierRef' && isOverridden(s.key)) ? '<em title="元の色から変えてある">●</em>' : '';
  }

  private renderList(): void {
    const el = this.q<HTMLDivElement>('#pal-list');
    let html = '';
    let group = '';
    this.entries.forEach((e, i) => {
      if (e.group !== group) {
        group = e.group;
        html += `<h4 class="pal-group">${esc(group)}</h4>`;
      }
      html += `
        <button class="pal-item ${e === this.sel ? 'selected' : ''}" data-i="${i}">
          <span class="pal-item-name"><b>${esc(e.name)}</b><span class="pal-mark">${this.changedMark(e)}</span><small>${esc(e.sub)}</small></span>
          <span class="pal-swatches">${this.swatches(e)}</span>
        </button>`;
    });
    el.innerHTML = html;
    el.querySelectorAll<HTMLButtonElement>('.pal-item').forEach((b) => {
      b.onclick = () => this.select(this.entries[Number(b.dataset.i)]);
    });
    this.updateStatus();
  }

  /** 色を変えた後、一覧のその行のパレットと「変更あり」の印を更新する */
  private updateRow(e: Entry): void {
    const row = this.q<HTMLDivElement>('#pal-list').querySelector<HTMLButtonElement>(`.pal-item[data-i="${this.entries.indexOf(e)}"]`);
    if (!row) return;
    row.querySelector('.pal-swatches')!.innerHTML = this.swatches(e);
    row.querySelector('.pal-mark')!.innerHTML = this.changedMark(e);
    this.updateStatus();
  }

  private updateStatus(saved = true): void {
    const el = this.q<HTMLParagraphElement>('#pal-status');
    if (!saved) {
      el.className = 'ed-issue err';
      el.textContent = '⚠ 保存できません（ブラウザの保存領域が使えません）';
    } else if (differsFromBundled()) {
      el.className = 'ed-issue warn';
      el.textContent = '● このブラウザだけの変更があります（他の人の画面には出ません）';
    } else {
      el.className = 'ed-issue ok';
      el.textContent = '✓ 同梱の配色と同じです';
    }
  }

  private select(e: Entry): void {
    this.sel = e;
    this.root.querySelectorAll<HTMLButtonElement>('.pal-item').forEach((b) => {
      b.classList.toggle('selected', this.entries[Number(b.dataset.i)] === e);
    });
    this.renderEdit();
    this.buildPreview(true);
  }

  // ---- 色の調整（右パネル） ----

  private renderEdit(): void {
    const e = this.sel;
    const el = this.q<HTMLDivElement>('#pal-edit');
    const range = (ch: string, name: string, min: number, max: number, v: number, unit: string) => `
      <label class="pal-row"><span>${name}</span><input type="range" data-ch="${ch}" min="${min}" max="${max}" step="1" value="${v}" /><output data-out="${ch}">${v}${unit}</output></label>`;
    const blocks = e.slots.map((s, i) => {
      if (s.kind === 'tierRef') {
        return `
          <div class="pal-slot">
            <div class="pal-slot-head"><i class="pal-chip" style="${tierStripes()}"></i><b>料金帯の色の部分</b></div>
            <p class="lobby-note dim">棚の料金帯（金・銀・銅・水色）の色で塗られる。モジュールごとではなく「料金帯の色」で変える</p>
            <button class="btn" data-goto-tiers>料金帯の色を開く</button>
          </div>`;
      }
      if (s.kind === 'tex') {
        const t = s.get();
        return `
          <div class="pal-slot" data-slot="${i}">
            <div class="pal-slot-head"><i class="pal-chip tex">T</i><b>${esc(s.label)}</b><small>${esc(s.note)}</small><button class="pal-undo" data-undo>↺ 元に戻す</button></div>
            ${range('h', '色相', -180, 180, t.h, '°')}
            ${range('s', '彩度', -100, 100, t.s, '')}
            ${range('l', '明度', -100, 100, t.l, '')}
            <p class="lobby-note dim">テクスチャは絵柄を保ったまま、全体の色相・彩度・明度をずらす（0 が元のまま）</p>
          </div>`;
      }
      const c = s.get();
      const hsl = toHsl(c);
      return `
        <div class="pal-slot" data-slot="${i}">
          <div class="pal-slot-head"><i class="pal-chip" data-chip style="background:${hex(c)}"></i><b>${esc(s.label)}</b><small>${esc(s.note)}</small><button class="pal-undo" data-undo>↺ 元に戻す</button></div>
          ${range('h', '色相 H', 0, 360, hsl.h, '°')}
          ${range('s', '彩度 S', 0, 100, hsl.s, '%')}
          ${range('l', '明度 L', 0, 100, hsl.l, '%')}
          <label class="pal-row"><span>HEX</span><input class="pal-hex" data-hex maxlength="7" spellcheck="false" value="${hex(c)}" /><span class="pal-orig" title="元の色"><i style="background:${hex(s.base)}"></i>元 ${hex(s.base)}</span></label>
        </div>`;
    });
    el.innerHTML = `
      <h3 class="section-title">${esc(e.name)} <small>${esc(e.sub)}</small></h3>
      ${blocks.join('') || '<p class="lobby-note dim">このモジュールには変えられる色がありません</p>'}
      ${e.slots.some((s) => s.kind !== 'tierRef') ? '<button class="btn ed-danger" id="pal-undo-all">この一覧の色をすべて元に戻す</button>' : ''}
    `;
    el.querySelector<HTMLButtonElement>('[data-goto-tiers]')?.addEventListener('click', () => this.select(this.entries[0]));
    const undoAll = el.querySelector<HTMLButtonElement>('#pal-undo-all');
    if (undoAll) {
      undoAll.onclick = () => {
        let ok = true;
        for (const s of e.slots) if (s.kind !== 'tierRef') ok = s.set(null) && ok;
        this.renderEdit();
        this.updateRow(e);
        this.updateStatus(ok);
      };
    }
    el.querySelectorAll<HTMLDivElement>('[data-slot]').forEach((block) => {
      const s = e.slots[Number(block.dataset.slot)];
      if (s.kind === 'color') this.bindColor(e, s, block);
      else if (s.kind === 'tex') this.bindTex(e, s, block);
    });
  }

  private bindColor(e: Entry, s: Extract<UiSlot, { kind: 'color' }>, block: HTMLDivElement): void {
    const input = (ch: string) => block.querySelector<HTMLInputElement>(`[data-ch="${ch}"]`)!;
    const out = (ch: string) => block.querySelector<HTMLOutputElement>(`[data-out="${ch}"]`)!;
    const hexIn = block.querySelector<HTMLInputElement>('[data-hex]')!;
    const chip = block.querySelector<HTMLElement>('[data-chip]')!;
    // スライダーの値は色から逆算し直さない（彩度 0・明度 0/100 で色相が失われて、つまみが飛ぶのを防ぐ）
    const hsl = toHsl(s.get());
    const paint = () => {
      input('h').value = String(hsl.h);
      input('s').value = String(hsl.s);
      input('l').value = String(hsl.l);
      out('h').textContent = `${hsl.h}°`;
      out('s').textContent = `${hsl.s}%`;
      out('l').textContent = `${hsl.l}%`;
      chip.style.background = hex(s.get());
      // つまみの溝に、動かしたときの色の変化を出す
      input('h').style.background = 'linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)';
      input('s').style.background = `linear-gradient(90deg,hsl(${hsl.h} 0% ${hsl.l}%),hsl(${hsl.h} 100% ${hsl.l}%))`;
      input('l').style.background = `linear-gradient(90deg,#000,hsl(${hsl.h} ${hsl.s}% 50%),#fff)`;
    };
    const apply = (c: number | null) => {
      const ok = s.set(c);
      paint();
      this.updateRow(e);
      this.updateStatus(ok);
    };
    for (const ch of ['h', 's', 'l'] as const) {
      input(ch).oninput = () => {
        hsl[ch] = Number(input(ch).value);
        const c = fromHsl(hsl.h, hsl.s, hsl.l);
        hexIn.value = hex(c);
        apply(c);
      };
    }
    hexIn.onchange = () => {
      const m = /^#?([0-9a-f]{6})$/i.exec(hexIn.value.trim());
      if (!m) {
        hexIn.value = hex(s.get());
        return;
      }
      const c = parseInt(m[1], 16);
      Object.assign(hsl, toHsl(c));
      hexIn.value = hex(c);
      apply(c);
    };
    block.querySelector<HTMLButtonElement>('[data-undo]')!.onclick = () => {
      Object.assign(hsl, toHsl(s.base));
      hexIn.value = hex(s.base);
      apply(null);
    };
    paint();
  }

  private bindTex(e: Entry, s: Extract<UiSlot, { kind: 'tex' }>, block: HTMLDivElement): void {
    const input = (ch: string) => block.querySelector<HTMLInputElement>(`[data-ch="${ch}"]`)!;
    const out = (ch: string) => block.querySelector<HTMLOutputElement>(`[data-out="${ch}"]`)!;
    const t = { ...s.get() };
    const paint = () => {
      for (const ch of ['h', 's', 'l'] as const) {
        input(ch).value = String(t[ch]);
        out(ch).textContent = `${t[ch] > 0 ? '+' : ''}${t[ch]}${ch === 'h' ? '°' : ''}`;
      }
    };
    const apply = (v: TexShift | null) => {
      const ok = s.set(v);
      paint();
      this.updateRow(e);
      this.updateStatus(ok);
    };
    for (const ch of ['h', 's', 'l'] as const) {
      input(ch).oninput = () => {
        t[ch] = Number(input(ch).value);
        apply(t);
      };
    }
    block.querySelector<HTMLButtonElement>('[data-undo]')!.onclick = () => {
      t.h = t.s = t.l = 0;
      apply(null);
    };
    paint();
  }

  // ---- 書き出し・読み込み ----

  private message(text: string): void {
    this.q<HTMLParagraphElement>('#pal-msg').textContent = text;
  }

  private exportFile(): void {
    const url = URL.createObjectURL(new Blob([exportPalette()], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'module_palette.json';
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.message('module_palette.json を書き出しました。src/assets/module_palette.json と差し替えると全員に反映されます');
  }

  private async importFile(input: HTMLInputElement): Promise<void> {
    const f = input.files?.[0];
    input.value = ''; // 同じファイルをもう一度選べるようにする
    if (!f) return;
    let data = null;
    try {
      data = normalizePalette(JSON.parse(await f.text()));
    } catch {
      // JSONとして読めない
    }
    if (this.disposed) return;
    if (!data) {
      this.message('読み込めませんでした（配色のJSONではありません）');
      return;
    }
    const ok = replacePalette(data);
    this.refreshAll(ok);
    this.message(`「${f.name}」の配色を読み込みました`);
  }

  /** 同梱の配色に戻す。2回押しで確定（1回目は確認の表示に変わるだけ） */
  private resetAll(): void {
    const btn = this.q<HTMLButtonElement>('#pal-reset');
    if (!btn.classList.contains('armed')) {
      btn.classList.add('armed');
      btn.textContent = 'もう一度押すと、このブラウザでの変更を捨てる';
      this.resetArmTimer = window.setTimeout(() => this.disarmReset(), 3000);
      return;
    }
    this.disarmReset();
    const ok = resetToBundled();
    this.refreshAll(ok);
    this.message('同梱の配色に戻しました');
  }

  private disarmReset(): void {
    window.clearTimeout(this.resetArmTimer);
    const btn = this.q<HTMLButtonElement>('#pal-reset');
    btn.classList.remove('armed');
    btn.textContent = '同梱の配色に戻す';
  }

  /** 配色が丸ごと変わった後の再表示 */
  private refreshAll(saved: boolean): void {
    this.renderList();
    this.renderEdit();
    this.buildPreview(false);
    this.updateStatus(saved);
  }

  // ---- 3D プレビュー ----

  /** 選んだものの見本を作り直す。モジュールならその 1 個、共通の色なら見本の店。frame=true でカメラも合わせ直す */
  private buildPreview(frame: boolean): void {
    this.clearScene();
    const box = new THREE.Box3();
    this.showingSample = !this.sel.mod;
    if (this.sel.mod) {
      this.sampleVersion = -1;
      // 照明と背景はゲーム（world.ts）と同じ
      this.scene.background = new THREE.Color(0xd7d3cc);
      this.scene.add(new THREE.HemisphereLight(0xffffff, 0x777777, 1.6));
      const dir = new THREE.DirectionalLight(0xffffff, 1.2);
      dir.position.set(8, 20, 10);
      this.scene.add(dir);
      const obj = moduleObject(this.sel.mod, PRICE_TIERS[0].color);
      obj.traverse((o) => {
        if (o instanceof THREE.Mesh && o.material.userData.owned) this.owned.push(o.material);
      });
      this.scene.add(obj);
      box.copy(this.sel.mod.box);
    } else {
      this.sampleVersion = paletteVersion();
      const stage = toStageDef(SAMPLE_STAGE, '__palette');
      buildWorld(this.scene, 1, stage);
      const r = stage.floors[0].rect;
      box.set(new THREE.Vector3(r.minX, 0, r.minZ), new THREE.Vector3(r.maxX, 2.6, r.maxZ));
    }
    if (!frame) return;
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(0.15, box.getSize(new THREE.Vector3()).length() / 2);
    const dist = (radius / Math.sin((this.camera.fov * Math.PI) / 360)) * (this.sel.mod ? 1.15 : 0.8);
    this.camera.position.copy(center).addScaledVector(new THREE.Vector3(0.45, 0.55, 1).normalize(), dist);
    this.controls.target.copy(center);
  }

  /** プレビューのシーンを空にする。モジュール集と共有のジオメトリ・マテリアルは破棄しない */
  private clearScene(): void {
    this.scene.traverse((o) => {
      if (o instanceof THREE.InstancedMesh) o.dispose();
      else if (this.showingSample) disposeObject(o); // 見本の店の床・壁・看板の文字（モジュール 1 個のときは全部共有）
    });
    for (const o of this.owned) o.dispose();
    this.owned = [];
    this.scene.clear();
  }

  private loop = (): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.loop);
    const view = this.q<HTMLDivElement>('#pal-view');
    const w = view.clientWidth;
    const h = view.clientHeight;
    if (w === 0 || h === 0) return;
    const canvas = this.renderer.domElement;
    if (canvas.clientWidth !== w || canvas.clientHeight !== h) {
      this.renderer.setSize(w, h);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    // 料金帯・コード製の部分の色は置いた時点で固定されるので、変わっていたら見本の店を作り直す
    if (!this.sel.mod && this.sampleVersion !== paletteVersion()) this.buildPreview(false);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  // ---- 表示の切り替え ----

  show(): void {
    this.root.classList.remove('hidden');
    if (this.running) return;
    this.running = true;
    this.raf = requestAnimationFrame(this.loop);
  }

  hide(): void {
    this.root.classList.add('hidden');
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  /** リソース解放（rAF・タイマー・Three.js 資源・DOM） */
  dispose(): void {
    this.disposed = true;
    this.running = false;
    cancelAnimationFrame(this.raf);
    window.clearTimeout(this.resetArmTimer);
    this.controls.dispose();
    // 閉じるときは共有分も含めて解放する（次に描く画面で作り直される）
    this.scene.traverse(disposeObject);
    for (const o of this.owned) o.dispose();
    this.owned = [];
    this.scene.clear();
    this.renderer.dispose();
    this.root.remove();
  }
}
