/**
 * 店内の配色（ゲーム全体で共通）。店内モジュール（storeModules.ts）のマテリアルごとの色・テクスチャの色ずらし、
 * 料金帯の色（config.PRICE_TIERS）、コードで作っている部分（棚の芯・背板・壁・床）の色の「上書き」を持つ。
 * 上書きが無い項目は元の色（Blender のマテリアル色・コードの既定値）のまま。
 *
 * 同梱の配色は src/assets/module_palette.json（全クライアント共通）。ステージエディタの「色」で変えた内容は
 * このブラウザ（localStorage）に保存され、同梱の配色より優先される。全員に反映するには、エディタで JSON を書き出して
 * src/assets/module_palette.json を差し替える。
 *
 * 対戦中（作戦会議〜ターン）は、まんびきしているチームに応じたターン用の配色に切り替わる（setTurnPalette）。
 * TEAM BLUE がまんびきするターンは module_palette_pink.json、TEAM PINK がまんびきするターンは module_palette_blue.json
 * （まんびきされる側＝監視サイドの店の色）。ターン用の配色は保存せず、対戦を抜けると上の配色に戻る。
 */
import bundledRaw from '../assets/module_palette.json';
import turnBlueRaw from '../assets/module_palette_blue.json';
import turnPinkRaw from '../assets/module_palette_pink.json';
import { PRICE_TIERS } from '../config';
import type { Team } from '../types';
import { allStoreModules, setModuleSolidColor, setModuleTexShift, storeModule } from './storeModules';

/** テクスチャの色ずらし。h=色相の回転（度。-180〜180） / s=彩度 / l=明度（どちらも -100〜100。0 で元のまま） */
export interface TexShift {
  h: number;
  s: number;
  l: number;
}

/**
 * 配色の上書き（JSON にそのまま書き出す形）。
 * colors のキー: `<モジュールID>/<マテリアル名>`（単色）・`tier/<料金帯の番号>`・`env/<EnvId>`。値は `#rrggbb`。
 * tex のキー: `<モジュールID>/<マテリアル名>`
 */
export interface PaletteData {
  v: 1;
  colors: Record<string, string>;
  tex: Record<string, TexShift>;
}

/** コードで作っている部分の色（モジュールではないので Blender では変えられない） */
export const ENV_SLOTS = [
  { id: 'core', name: '棚の芯・ゴンドラの背板', base: 0x254fc4 },
  { id: 'back', name: '壁面ケースの背板', base: 0x1f47b5 },
  { id: 'wall', name: '店の壁', base: 0x1f47b5 },
  { id: 'floorA', name: '床のタイル（赤）', base: 0xe8482e },
  { id: 'floorB', name: '床のタイル（白）', base: 0xf5f1e8 },
] as const;
export type EnvId = (typeof ENV_SLOTS)[number]['id'];

const LS_KEY = 'dorobo-module-palette';
/** 料金帯の元の色（PRICE_TIERS を書き換える前に控える） */
const TIER_BASE: readonly number[] = PRICE_TIERS.map((t) => t.color);

export const solidKey = (moduleId: string, material: string) => `${moduleId}/${material}`;
export const tierKey = (i: number) => `tier/${i}`;
export const envKey = (id: EnvId) => `env/${id}`;

const toHex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;
const fromHex = (s: string) => parseInt(s.slice(1), 16);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 外から来たデータ（同梱の JSON・localStorage・読み込んだファイル）を正しい形に整える。読めなければ null */
export function normalizePalette(raw: unknown): PaletteData | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1) return null;
  const out: PaletteData = { v: 1, colors: {}, tex: {} };
  if (r.colors && typeof r.colors === 'object') {
    for (const [k, v] of Object.entries(r.colors as Record<string, unknown>)) {
      if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) out.colors[k] = v.toLowerCase();
    }
  }
  if (r.tex && typeof r.tex === 'object') {
    for (const [k, v] of Object.entries(r.tex as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const t = v as Record<string, unknown>;
      const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
      const shift = { h: clamp(Math.round(n(t.h)), -180, 180), s: clamp(Math.round(n(t.s)), -100, 100), l: clamp(Math.round(n(t.l)), -100, 100) };
      if (shift.h !== 0 || shift.s !== 0 || shift.l !== 0) out.tex[k] = shift;
    }
  }
  return out;
}

const EMPTY: PaletteData = { v: 1, colors: {}, tex: {} };
const bundled: PaletteData = normalizePalette(bundledRaw) ?? EMPTY;
const copy = (p: PaletteData): PaletteData => JSON.parse(JSON.stringify(p)) as PaletteData;

/** いま効いている配色（このブラウザに保存した配色があればそれ、無ければ同梱の配色） */
let current: PaletteData = copy(bundled);
let version = 0;

/** まんびきしているチームごとのターン用の配色（A = TEAM PINK がまんびき → 青の店 / B = TEAM BLUE がまんびき → ピンクの店） */
const TURN_PALETTES: Record<Team, PaletteData> = {
  A: normalizePalette(turnBlueRaw) ?? EMPTY,
  B: normalizePalette(turnPinkRaw) ?? EMPTY,
};
/** 対戦中だけ current の代わりに効かせる配色（null なら current） */
let turnPalette: PaletteData | null = null;
/** いま画面に出ている配色 */
const shown = (): PaletteData => turnPalette ?? current;

/**
 * 対戦のターン用の配色に切り替える（miceTeam = そのターンにまんびきするチーム。null で普段の配色に戻す）。
 * 料金帯とコード製の部分の色は置いた時点で固定されるので、店内（Game・マップ）を作る前に呼ぶ
 */
export function setTurnPalette(miceTeam: Team | null): void {
  const next = miceTeam ? TURN_PALETTES[miceTeam] : null;
  if (next === turnPalette) return;
  turnPalette = next;
  applyAll();
}

/**
 * 配色が変わるたびに増える番号。料金帯の色とコード製の部分の色は、置いた時点の色が固定されるので、
 * この番号が変わっていたらシーンを作り直す（モジュールの単色・テクスチャはその場で変わる）
 */
export function paletteVersion(): number {
  return version;
}

/** 起動時に一度だけ呼ぶ（店内モジュールを読み込んだ後）。保存してある配色を読んで全体に反映する */
export function initPalette(): void {
  try {
    const saved = normalizePalette(JSON.parse(localStorage.getItem(LS_KEY) ?? 'null'));
    if (saved) current = saved;
  } catch {
    // localStorage が使えない・壊れている場合は同梱の配色
  }
  applyAll();
}

function save(): boolean {
  try {
    if (JSON.stringify(current) === JSON.stringify(bundled)) localStorage.removeItem(LS_KEY);
    else localStorage.setItem(LS_KEY, JSON.stringify(current));
    return true;
  } catch {
    return false;
  }
}

function applyTex(moduleId: string, material: string): void {
  const mod = storeModule(moduleId);
  if (!mod) return;
  const t = shown().tex[solidKey(moduleId, material)];
  setModuleTexShift(mod, material, t?.h ?? 0, (t?.s ?? 0) / 100, (t?.l ?? 0) / 100);
}

/** 配色を全部のモジュール・料金帯に反映し直す */
function applyAll(): void {
  for (const mod of allStoreModules()) {
    for (const slot of mod.slots) {
      if (slot.kind === 'solid') {
        const c = shown().colors[solidKey(mod.id, slot.name)];
        setModuleSolidColor(mod, slot.name, c ? fromHex(c) : null);
      } else if (slot.kind === 'tex') {
        applyTex(mod.id, slot.name);
      }
    }
  }
  // 料金帯の色は config.PRICE_TIERS を書き換える（棚・マップ・エディタが同じ配列を見ている）
  PRICE_TIERS.forEach((t, i) => {
    const c = shown().colors[tierKey(i)];
    t.color = c ? fromHex(c) : TIER_BASE[i];
  });
  version++;
}

// ---- 参照 ----

/** モジュールの単色スロットのいまの色（上書きが無ければ元の色 base） */
export function solidColor(moduleId: string, material: string, base: number): number {
  const c = current.colors[solidKey(moduleId, material)];
  return c ? fromHex(c) : base;
}

export function texShift(moduleId: string, material: string): TexShift {
  return current.tex[solidKey(moduleId, material)] ?? { h: 0, s: 0, l: 0 };
}

export function tierBaseColor(i: number): number {
  return TIER_BASE[i];
}

/** コードで作っている部分のいまの色 */
export function envColor(id: EnvId): number {
  const c = shown().colors[envKey(id)];
  return c ? fromHex(c) : ENV_SLOTS.find((s) => s.id === id)!.base;
}

/** 上書きがあるか（キーは solidKey / tierKey / envKey。テクスチャは solidKey） */
export function isOverridden(key: string): boolean {
  return key in current.colors || key in current.tex;
}

/** このブラウザの配色が同梱の配色と違うか（書き出して同梱すると一致する） */
export function differsFromBundled(): boolean {
  return JSON.stringify(current) !== JSON.stringify(bundled);
}

// ---- 変更（どれもブラウザに保存する。保存できたら true） ----

/** モジュールの単色スロットの色を変える（null で元の色に戻す） */
export function setSolidColor(moduleId: string, material: string, color: number | null): boolean {
  const key = solidKey(moduleId, material);
  if (color === null) delete current.colors[key];
  else current.colors[key] = toHex(color);
  const mod = storeModule(moduleId);
  if (mod) setModuleSolidColor(mod, material, color);
  version++;
  return save();
}

/** モジュールのテクスチャの色ずらしを変える（null で元に戻す） */
export function setTexShift(moduleId: string, material: string, shift: TexShift | null): boolean {
  const key = solidKey(moduleId, material);
  if (!shift || (shift.h === 0 && shift.s === 0 && shift.l === 0)) delete current.tex[key];
  else current.tex[key] = { ...shift };
  applyTex(moduleId, material);
  version++;
  return save();
}

/** 料金帯の色を変える（null で元の色に戻す） */
export function setTierColor(i: number, color: number | null): boolean {
  if (color === null) delete current.colors[tierKey(i)];
  else current.colors[tierKey(i)] = toHex(color);
  PRICE_TIERS[i].color = color ?? TIER_BASE[i];
  version++;
  return save();
}

/** コードで作っている部分の色を変える（null で元の色に戻す） */
export function setEnvColor(id: EnvId, color: number | null): boolean {
  if (color === null) delete current.colors[envKey(id)];
  else current.colors[envKey(id)] = toHex(color);
  version++;
  return save();
}

/** 書き出し用（src/assets/module_palette.json にそのまま置ける形） */
export function exportPalette(): string {
  const sorted = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  return `${JSON.stringify({ v: 1, colors: sorted(current.colors), tex: sorted(current.tex) }, null, 2)}\n`;
}

/** 読み込んだ配色に丸ごと置き換える */
export function replacePalette(data: PaletteData): boolean {
  current = copy(data);
  applyAll();
  return save();
}

/** このブラウザでの変更を捨てて、同梱の配色に戻す */
export function resetToBundled(): boolean {
  return replacePalette(bundled);
}
