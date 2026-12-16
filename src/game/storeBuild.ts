import * as THREE from 'three';
import { envColor } from './modulePalette';
import { mulberry32 } from './rng';
import type { Rect, Side } from './stages';
import type { StoreCat } from './storeCats';
import { BOX_MODULE, ModuleBatch, productModules, storeModule, type ModuleAnchor, type StoreModule } from './storeModules';

/**
 * 店内モジュール（storeModules.ts）を並べて、棚・小物・出口の見た目を組み立てる。
 * 入力は「床の上の矩形＋種類＋売り場＋料金帯の色」だけなので、組み込みステージにもステージエディタ製にも同じように当てはまる。
 * 当たり判定・盗みスポット・カメラの遮蔽は world.ts が矩形から決めるもので、ここは見た目だけを作る。
 *
 * 向きの約束: モジュールはローカル +z が手前（お客さんが立つ側）、x が幅、y が上。
 * 棚の面（Side）ごとに「面の中央が原点・外向きが +z」の枠（Frame）を作り、その中にモジュールを置いていく。
 */

/** 棚の見た目の種類。gondola=両面の背の高い棚 / wall=壁面ケース（片面＋背板＋上の看板） / island=平台 */
export type ShelfStyle = 'gondola' | 'wall' | 'island';
/** 小物（盗めない障害物）の種類 */
export type PropKind = 'register' | 'basket';

export interface DressShelf {
  rect: Rect;
  /** 床面の高さ */
  y: number;
  style: ShelfStyle;
  /** 商品が並ぶ面（盗める面） */
  sides: Side[];
  /** 料金帯の色（天板・エンド看板の地・平台の中段に出る） */
  tier: number;
  /** 売り場（並べる商品と看板の文字） */
  cat: StoreCat;
  /** 看板の文字。空なら売り場名 */
  label: string;
  /** 看板を出すか */
  sign: boolean;
  /** 商品の並びを決める乱数の種（ステージのデータだけから決めて、全クライアントで同じ並びにする） */
  seed: number;
  /** 壁面ケースの向きが決まらないとき（盗める面が無い）に、店の内側を向かせるための床の範囲 */
  floor: Rect;
}

const TEXT_RED = '#e53a2e';
const TEXT_BLUE = '#254fc4';
const FONT = '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Yu Gothic", sans-serif';
/** 壁面ケースの上の白帯に流す文字と、その 1 周期の長さ（m） */
const SLOGAN = 'EVERY DAY  -  SELECTED WITH LOVE  -  FRESH  -  TASTY  -  LOW PRICE  -  OPEN 24H  -  ';
const SLOGAN_LEN = 9;

/**
 * 1 フロアに並べる商品の三角形の上限。超える分は、同じ商品のまとまり（フェイス）単位で間引いて棚に空きを作る。
 * 広いステージでも描画の負荷が青天井にならないようにするためのもので、見た目を詰めたいときはここを上げる
 */
const PRODUCT_TRI_BUDGET = 420_000;

const SIDE_YAW: Record<Side, number> = { s: 0, e: Math.PI / 2, n: Math.PI, w: -Math.PI / 2 };

const tmpPos = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpScale = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** 位置と Y 軸まわりの向きだけを持つ枠。ローカル座標 → ワールド行列を作る */
class Frame {
  private m = new THREE.Matrix4();

  constructor(
    readonly x: number,
    readonly y: number,
    readonly z: number,
    readonly yaw: number,
  ) {
    this.m.makeRotationY(yaw).setPosition(x, y, z);
  }

  /** ローカルの (lx, ly, lz) に、向き extraYaw・大きさ (sx, sy, sz) で置くための行列 */
  mat(lx: number, ly: number, lz: number, sx = 1, sy = 1, sz = 1, extraYaw = 0): THREE.Matrix4 {
    tmpPos.set(lx, ly, lz).applyMatrix4(this.m);
    tmpQuat.setFromAxisAngle(UP, this.yaw + extraYaw);
    return new THREE.Matrix4().compose(tmpPos, tmpQuat, tmpScale.set(sx, sy, sz));
  }

  /** ローカルの (lx, ly, lz) を原点とし、extraYaw だけ回した子の枠 */
  sub(lx: number, ly: number, lz: number, extraYaw = 0): Frame {
    tmpPos.set(lx, ly, lz).applyMatrix4(this.m);
    return new Frame(tmpPos.x, tmpPos.y, tmpPos.z, this.yaw + extraYaw);
  }
}

/** 矩形の side の面の枠（原点=面の中央、+z=外向き）と、面に沿った長さ・奥行き */
function faceOf(rect: Rect, y: number, side: Side): { frame: Frame; length: number; depth: number } {
  const w = rect.maxX - rect.minX;
  const d = rect.maxZ - rect.minZ;
  const cx = (rect.minX + rect.maxX) / 2;
  const cz = (rect.minZ + rect.maxZ) / 2;
  if (side === 's') return { frame: new Frame(cx, y, rect.maxZ, SIDE_YAW.s), length: w, depth: d };
  if (side === 'n') return { frame: new Frame(cx, y, rect.minZ, SIDE_YAW.n), length: w, depth: d };
  if (side === 'e') return { frame: new Frame(rect.maxX, y, cz, SIDE_YAW.e), length: d, depth: w };
  return { frame: new Frame(rect.minX, y, cz, SIDE_YAW.w), length: d, depth: w };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class StoreBuilder {
  private batch = new ModuleBatch();
  /** 並べた商品（同じ商品のまとまりごと）。build のときに上限に合わせて間引いてから batch に入れる */
  private productGroups: { id: string; tris: number; matrices: THREE.Matrix4[] }[] = [];
  private labels: THREE.Mesh[] = [];
  private textures = new Map<string, THREE.CanvasTexture>();
  private planeGeo = new THREE.PlaneGeometry(1, 1);

  // -------------------------------------------------------------------------
  // 棚
  // -------------------------------------------------------------------------

  shelf(s: DressShelf): void {
    if (s.style === 'island') this.island(s);
    else if (s.style === 'wall') this.wallCase(s);
    else this.gondola(s);
  }

  /**
   * ゴンドラ（背の高い棚）。長い 2 面に棚スパンを並べ、短い面（端）は盗める面ならエンド陳列、そうでなければ側板＋エンド看板。
   * 盗めない面（壁や隣の棚に接している・エディタで × にした面）は背板だけにする
   */
  private gondola(s: DressShelf): void {
    const bay = storeModule('gondola_bay');
    const H = bay?.size.y ?? 2.2;
    const w = s.rect.maxX - s.rect.minX;
    const d = s.rect.maxZ - s.rect.minZ;
    const alongX = w >= d;
    const L = alongX ? w : d;
    const D = alongX ? d : w;
    // 棚の枠: 原点=中心、x=長手、+z=片方の長い面の外向き
    const f = new Frame((s.rect.minX + s.rect.maxX) / 2, s.y, (s.rect.minZ + s.rect.maxZ) / 2, alongX ? 0 : Math.PI / 2);
    const zPlus: Side = alongX ? 's' : 'e';
    const zMinus: Side = alongX ? 'n' : 'w';
    const xPlus: Side = alongX ? 'e' : 'n';
    const xMinus: Side = alongX ? 'w' : 's';
    const open = (side: Side) => s.sides.includes(side);
    const rng = mulberry32(s.seed);

    // 端: 盗める面ならエンド陳列（短い棚スパン）、そうでなければ側板
    const capDepth = clamp(L * 0.18, 0.35, 0.62);
    const capOf = (side: Side) => (open(side) ? capDepth : 0.04);
    const cap0 = capOf(xMinus);
    const cap1 = capOf(xPlus);
    const runLen = Math.max(0.2, L - cap0 - cap1);
    const runX = (cap0 - cap1) / 2;
    let signed = false;
    for (const [side, dir] of [[xMinus, -1], [xPlus, 1]] as const) {
      const end = f.sub((dir * L) / 2, 0, 0, (dir * Math.PI) / 2);
      if (open(side)) {
        this.bayRun(end, 'gondola_bay', D, capDepth, 0, s, rng);
        continue;
      }
      const panel = storeModule('gondola_end');
      if (panel) this.batch.add('gondola_end', f.mat(dir * (L / 2 - 0.02), 0, 0, 1, H / panel.size.y, D / panel.size.z));
      const sign = storeModule('end_sign');
      if (s.sign && sign && D >= 0.7) {
        const k = Math.min(1, (D - 0.06) / sign.size.x);
        this.batch.add('end_sign', end.mat(0, 0, 0.004, k, k, k), s.tier);
        this.anchorLabel(end, sign.anchors.label, k, 0.004, s);
        signed = true;
      }
    }

    // 長い面
    const nOpen = (open(zPlus) ? 1 : 0) + (open(zMinus) ? 1 : 0);
    const faceDepth = nOpen === 2 ? Math.min(D / 2 - 0.02, 0.95) : nOpen === 1 ? Math.min(D - 0.06, 0.95) : 0;
    for (const [side, dir] of [[zPlus, 1], [zMinus, -1]] as const) {
      if (!open(side)) continue;
      const face = f.sub(runX, 0, (dir * D) / 2, dir > 0 ? 0 : Math.PI);
      this.bayRun(face, 'gondola_bay', runLen, faceDepth, 0, s, rng);
    }
    // 芯（棚スパンの背中どうしの間。盗めない面はここが背板になる）
    const z0 = -D / 2 + (open(zMinus) ? faceDepth : 0);
    const z1 = D / 2 - (open(zPlus) ? faceDepth : 0);
    if (z1 - z0 > 0.005) this.box(f, runX, 0, (z0 + z1) / 2, runLen, H, z1 - z0, envColor('core'));
    // 天板（料金帯の色）
    this.cap(f, 0, H, 0, L, D, s.tier);

    // 両端ともエンド陳列で看板を付ける場所が無いときは、天板の上にポール看板を立てる
    const pole = storeModule('island_sign');
    if (s.sign && !signed && pole && L >= 1.6) {
      const lift = H + 0.06 - pole.box.min.y;
      this.batch.add('island_sign', f.mat(0, lift, 0), s.tier);
      this.anchorLabel(f.sub(0, lift, 0), pole.anchors.label, 1, 0, s);
      this.anchorLabel(f.sub(0, lift, 0), pole.anchors.label_b, 1, 0, s);
    }
  }

  /**
   * 壁面ケース。正面の 1 面だけに棚スパンを並べ、背中側は壁色の背板。
   * 看板を出すときは背板を伸ばして白帯と売り場ボードを載せる（手前の壁沿い＝正面が奥向きのケースは、
   * まんびきサイドの追従カメラから売り場が隠れないよう看板なしの低い背板にする）
   */
  private wallCase(s: DressShelf): void {
    const bay = storeModule('wallcase_bay');
    const H = bay?.size.y ?? 2.0;
    const front = this.wallFront(s);
    const { frame: f, length: L, depth: D } = faceOf(s.rect, s.y, front);
    const rng = mulberry32(s.seed);
    const fd = clamp(D - 0.25, Math.min(0.4, D * 0.7), 0.75);
    const header = s.sign && front !== 'n';
    const backH = header ? H + 0.56 : H;

    this.bayRun(f, 'wallcase_bay', Math.max(0.2, L - 0.08), fd, 0, s, rng);
    const end = storeModule('wallcase_end');
    if (end) {
      for (const dir of [-1, 1]) {
        this.batch.add('wallcase_end', f.mat(dir * (L / 2 - 0.02), 0, -fd, 1, H / end.size.y, fd / end.size.z));
      }
    }
    // 背板と天板
    if (D - fd > 0.005) this.box(f, 0, 0, -(D + fd) / 2, L, backH, D - fd, envColor('back'));
    if (header) this.cap(f, 0, H, -fd / 2, L, fd, s.tier);
    else this.cap(f, 0, H, -D / 2, L, D, s.tier);
    if (!header) return;

    // 白帯（スローガン）
    const band = storeModule('wall_band');
    if (band) {
      const by = H + 0.14 + band.size.y / 2;
      this.batch.add('wall_band', f.mat(0, by, -fd, L / band.size.x, 1, 1));
      const a = band.anchors.label;
      if (a) this.sloganLabel(f, 0, by + a.pos.y, -fd + a.pos.z, L, a.size.y * 0.62);
    }
    // 売り場ボード（長いケースには等間隔に複数）
    const board = storeModule('wall_board');
    if (board && L >= 2.4) {
      const n = Math.max(1, Math.round(L / 9));
      const k = Math.min(0.8, (L - 0.3) / board.size.x);
      const cy = backH + 0.12 + (board.size.y * k) / 2;
      const backT = Math.min(0.14, D - fd);
      for (let i = 0; i < n; i++) {
        const bx = -L / 2 + ((i + 0.5) * L) / n;
        this.box(f, bx, backH, -fd - backT / 2, board.size.x * k + 0.16, board.size.y * k + 0.2, backT, envColor('back'));
        this.batch.add('wall_board', f.mat(bx, cy, -fd, k, k, k));
        this.anchorLabel(f.sub(bx, cy, -fd), board.anchors.label, k, 0, s);
      }
    }
  }

  /** 壁面ケースの正面。盗める面のうち長い面を優先。盗める面が無ければ店の内側を向く長い面 */
  private wallFront(s: DressShelf): Side {
    const w = s.rect.maxX - s.rect.minX;
    const d = s.rect.maxZ - s.rect.minZ;
    const lengthOf = (side: Side) => (side === 'n' || side === 's' ? w : d);
    if (s.sides.length > 0) return [...s.sides].sort((a, b) => lengthOf(b) - lengthOf(a))[0];
    if (w >= d) return (s.rect.minZ + s.rect.maxZ) / 2 < (s.floor.minZ + s.floor.maxZ) / 2 ? 's' : 'n';
    return (s.rect.minX + s.rect.maxX) / 2 < (s.floor.minX + s.floor.maxX) / 2 ? 'e' : 'w';
  }

  /** 平台。台と中段を矩形に合わせて引き伸ばし、天板のふちと中段の上に商品を並べ、中央にポール看板を立てる */
  private island(s: DressShelf): void {
    const base = storeModule('island_base');
    const riser = storeModule('island_riser');
    const w = s.rect.maxX - s.rect.minX;
    const d = s.rect.maxZ - s.rect.minZ;
    const cx = (s.rect.minX + s.rect.maxX) / 2;
    const cz = (s.rect.minZ + s.rect.maxZ) / 2;
    const f = new Frame(cx, s.y, cz, 0);
    const rng = mulberry32(s.seed);
    const sx = base ? w / base.size.x : 1;
    const sz = base ? d / base.size.z : 1;
    if (base) this.batch.add('island_base', f.mat(0, 0, 0, sx, 1, sz));
    if (riser) this.batch.add('island_riser', f.mat(0, 0, 0, sx, 1, sz), s.tier);
    const prods = productModules(s.cat.id);

    // 中段の大きさ（無ければ商品は天板のふちだけ）
    const rw = riser ? riser.size.x * sx : 0;
    const rd = riser ? riser.size.z * sz : 0;
    const topY = base?.anchors.top ? base.anchors.top.pos.y - base.anchors.top.size.y / 2 : (base?.size.y ?? 0.75);
    const ringX = (w - rw) / 2; // 東西のふちの奥行き
    const ringZ = (d - rd) / 2; // 南北のふちの奥行き
    for (const side of s.sides) {
      const ns = side === 'n' || side === 's';
      const face = faceOf(s.rect, s.y, side);
      // 四隅は南北の列に譲る
      const width = ns ? w - 0.16 : d - 2 * ringZ - 0.08;
      const depth = (ns ? ringZ : ringX) - 0.1;
      if (width > 0.2 && depth > 0.08) this.fillRow(face.frame, 0, topY, -0.07, width, 0.34, depth, prods, rng);
    }
    if (riser?.anchors.top && rw > 0.3 && rd > 0.3) {
      const a = riser.anchors.top;
      const y = a.pos.y - a.size.y / 2;
      const alongX = w >= d;
      const rect: Rect = { minX: cx - rw / 2, maxX: cx + rw / 2, minZ: cz - rd / 2, maxZ: cz + rd / 2 };
      for (const side of (alongX ? ['n', 's'] : ['e', 'w']) as Side[]) {
        const face = faceOf(rect, s.y, side);
        this.fillRow(face.frame, 0, y, -0.04, face.length - 0.1, 0.34, face.depth / 2 - 0.06, prods, rng);
      }
    }

    const pole = storeModule('island_sign');
    if (s.sign && pole) {
      const pf = new Frame(cx, s.y, cz, w >= d ? 0 : Math.PI / 2);
      this.batch.add('island_sign', pf.mat(0, 0, 0), s.tier);
      this.anchorLabel(pf, pole.anchors.label, 1, 0, s);
      this.anchorLabel(pf, pole.anchors.label_b, 1, 0, s);
    }
  }

  // -------------------------------------------------------------------------
  // 小物・出口
  // -------------------------------------------------------------------------

  /** 小物（レジ台・カゴ置き場）。矩形の大きさに合わせて台数を決めて並べる */
  prop(kind: PropKind, rect: Rect, y: number): void {
    const w = rect.maxX - rect.minX;
    const d = rect.maxZ - rect.minZ;
    const cx = (rect.minX + rect.maxX) / 2;
    const cz = (rect.minZ + rect.maxZ) / 2;
    if (kind === 'register') {
      const mod = storeModule('register');
      if (!mod) return;
      const alongX = w >= d;
      const L = alongX ? w : d;
      const D = alongX ? d : w;
      const f = new Frame(cx, y, cz, alongX ? 0 : Math.PI / 2);
      const n = Math.max(1, Math.round(L / 2));
      const sx = clamp((L / n - 0.2) / mod.size.x, 0.3, 1.15);
      const sz = clamp((D - 0.16) / mod.size.z, 0.3, 1.15);
      for (let i = 0; i < n; i++) {
        this.batch.add('register', f.mat(-L / 2 + ((i + 0.5) * L) / n, 0, 0, sx, 1, sz));
      }
      return;
    }
    const mod = storeModule('basket_stack');
    if (!mod) return;
    const f = new Frame(cx, y, cz, 0);
    const nx = Math.max(1, Math.round(w));
    const nz = Math.max(1, Math.round(d));
    const k = Math.min(1, (w / nx - 0.1) / (mod.size.x * 2 + 0.06), (d / nz - 0.1) / mod.size.z);
    for (let ix = 0; ix < nx; ix++) {
      for (let iz = 0; iz < nz; iz++) {
        const px = -w / 2 + ((ix + 0.5) * w) / nx;
        const pz = -d / 2 + ((iz + 0.5) * d) / nz;
        for (const dir of [-1, 1]) {
          this.batch.add('basket_stack', f.mat(px + dir * (mod.size.x / 2 + 0.03) * k, 0, pz, k, k, k));
        }
      }
    }
  }

  /** 出口のゲート（柱 2 本＋梁＋ EXIT の看板）。(x, z) は出口の中央で、看板は店内（+z）を向く */
  exit(x: number, halfW: number, z: number, y: number): void {
    const f = new Frame(x, y, z, 0);
    const post = storeModule('exit_post');
    const lintel = storeModule('exit_lintel');
    const top = post?.size.y ?? 2.45;
    for (const dir of [-1, 1]) this.batch.add('exit_post', f.mat(dir * halfW, 0, 0));
    if (lintel) this.batch.add('exit_lintel', f.mat(0, top, 0, (halfW * 2 + (post?.size.x ?? 0.25)) / lintel.size.x, 1, 1));
    const sign = storeModule('exit_sign');
    if (sign) {
      const k = Math.min(1, (halfW * 2) / sign.size.x);
      this.batch.add('exit_sign', f.mat(0, top + (lintel?.size.y ?? 0.2) + 0.02, 0, k, k, k));
    }
  }

  // -------------------------------------------------------------------------
  // 部品
  // -------------------------------------------------------------------------

  /**
   * 棚スパンを面に沿って並べ、各段（row アンカー）に商品を置く。
   * f は面の枠（+z が手前）。スパンは長さに合わせて幅を、depth に合わせて奥行きを伸縮する
   */
  private bayRun(f: Frame, bayId: string, length: number, depth: number, cx: number, s: DressShelf, rng: () => number): void {
    const mod = storeModule(bayId);
    if (!mod || depth <= 0.05) return;
    const n = Math.max(1, Math.round(length / mod.size.x));
    const sx = length / (n * mod.size.x);
    const sz = depth / mod.box.max.z;
    const prods = productModules(s.cat.id);
    const rows = Object.keys(mod.anchors)
      .filter((k) => k.startsWith('row'))
      .sort()
      .map((k) => mod.anchors[k]);
    for (let i = 0; i < n; i++) {
      const bx = cx - length / 2 + ((i + 0.5) * length) / n;
      this.batch.add(bayId, f.mat(bx, 0, -depth, sx, 1, sz));
      for (const a of rows) {
        const d = a.size.z * sz;
        this.fillRow(f, bx + a.pos.x * sx, a.pos.y - a.size.y / 2, -depth + (a.pos.z + a.size.z / 2) * sz, a.size.x * sx, a.size.y, d, prods, rng);
      }
    }
  }

  /**
   * 1 段分の商品を左から詰める。f のローカルで、x=cx を中心に幅 width、底が y、手前の端が zFront（奥へ -z）。
   * 同じ商品を数個ずつ（フェイス）並べ、次の商品に替える
   */
  private fillRow(
    f: Frame,
    cx: number,
    y: number,
    zFront: number,
    width: number,
    maxH: number,
    maxD: number,
    prods: StoreModule[],
    rng: () => number,
  ): void {
    const fit = prods.filter((p) => p.size.y <= maxH + 0.02 && p.size.z <= maxD + 0.12 && p.size.x <= width);
    if (fit.length === 0) return;
    const right = cx + width / 2;
    let x = cx - width / 2;
    let prev: StoreModule | null = null;
    while (x < right - 0.05) {
      let p = fit[Math.floor(rng() * fit.length)];
      if (p === prev && fit.length > 1) p = fit[(fit.indexOf(p) + 1) % fit.length];
      const pitch = p.size.x + 0.008;
      const room = Math.floor((right - x + 0.008) / pitch);
      if (room < 1) {
        // 残りが狭いときは、入る中でいちばん幅の広い商品で埋める
        const small = fit.filter((q) => q.size.x <= right - x).sort((a, b) => b.size.x - a.size.x)[0];
        if (!small) break;
        p = small;
      }
      const want = Math.max(1, Math.round((0.28 + rng() * 0.3) / p.size.x));
      const count = Math.min(want, Math.max(1, Math.floor((right - x + 0.008) / (p.size.x + 0.008))));
      const matrices: THREE.Matrix4[] = [];
      for (let i = 0; i < count; i++) {
        const px = x + p.size.x / 2 - (p.box.min.x + p.box.max.x) / 2;
        matrices.push(f.mat(px, y - p.box.min.y, zFront - p.box.max.z));
        x += p.size.x + 0.008;
      }
      this.productGroups.push({ id: p.id, tris: p.tris * count, matrices });
      x += 0.025;
      prev = p;
    }
  }

  /** 色付きの直方体（芯・背板など、モジュールにするほどでもない詰め物）。(lx, ly, lz) は底面の中心 */
  private box(f: Frame, lx: number, ly: number, lz: number, sx: number, sy: number, sz: number, color: number): void {
    this.batch.add(BOX_MODULE, f.mat(lx, ly, lz, sx, sy, sz), color);
  }

  /** 天板（料金帯の色）。(lx, ly, lz) は底面の中心、w×d は大きさ */
  private cap(f: Frame, lx: number, ly: number, lz: number, w: number, d: number, tier: number): void {
    const mod = storeModule('shelf_cap');
    if (mod) this.batch.add('shelf_cap', f.mat(lx, ly, lz, w / mod.size.x, 1, d / mod.size.z), tier);
  }

  // -------------------------------------------------------------------------
  // 看板の文字
  // -------------------------------------------------------------------------

  /** 看板モジュールの label アンカーの位置に、棚の看板の文字を載せる。k は看板モジュールの拡大率 */
  private anchorLabel(f: Frame, a: ModuleAnchor | undefined, k: number, zLift: number, s: DressShelf): void {
    if (!a) return;
    const w = a.size.x * k;
    const h = a.size.y * k;
    const text = s.label || s.cat.name;
    // 売り場名そのもの（または売り場名を含むラベル）のときだけ英語名を添える
    const sub = text.includes(s.cat.name) || s.cat.match.some((m) => text.includes(m)) ? s.cat.en : '';
    const tex = this.signTexture(text, sub, w / h);
    const mesh = new THREE.Mesh(
      this.planeGeo,
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }),
    );
    mesh.applyMatrix4(f.mat(a.pos.x * k, a.pos.y * k, a.pos.z * k + zLift, w, h, 1, a.rotY));
    this.labels.push(mesh);
  }

  /** 売り場の看板の文字（日本語名を赤で大きく、英語名を青で小さく）。背景は透明で、下の白いボードが透ける */
  private signTexture(text: string, sub: string, aspect: number): THREE.CanvasTexture {
    const key = `${text}|${sub}|${aspect.toFixed(2)}`;
    const hit = this.textures.get(key);
    if (hit) return hit;
    const W = 512;
    const H = Math.max(64, Math.round(W / aspect));
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d')!;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const mainH = sub ? H * 0.56 : H * 0.7;
    let px = Math.round(mainH);
    ctx.font = `900 ${px}px ${FONT}`;
    const tw = ctx.measureText(text).width;
    if (tw > W * 0.9) {
      px = Math.floor((px * W * 0.9) / tw);
      ctx.font = `900 ${px}px ${FONT}`;
    }
    ctx.fillStyle = TEXT_RED;
    ctx.fillText(text, W / 2, sub ? H * 0.4 : H * 0.52);
    if (sub) {
      ctx.font = `800 ${Math.round(H * 0.17)}px ${FONT}`;
      ctx.fillStyle = TEXT_BLUE;
      ctx.fillText(sub, W / 2, H * 0.81);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    this.textures.set(key, tex);
    return tex;
  }

  /** 白帯に流すスローガン。長さ length の帯に、文字を同じ大きさのまま繰り返して載せる（f のローカルで中心が (lx, ly, lz)） */
  private sloganLabel(f: Frame, lx: number, ly: number, lz: number, length: number, height: number): void {
    let tex = this.textures.get('slogan');
    if (!tex) {
      const canvas = document.createElement('canvas');
      canvas.width = 2048;
      canvas.height = 64;
      const ctx = canvas.getContext('2d')!;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = TEXT_BLUE;
      let px = 44;
      ctx.font = `900 ${px}px ${FONT}`;
      // 1 周期がちょうどテクスチャの幅になるよう文字の大きさを合わせる
      px = (px * canvas.width) / ctx.measureText(SLOGAN).width;
      ctx.font = `900 ${px}px ${FONT}`;
      ctx.fillText(SLOGAN, 0, canvas.height / 2 + 2);
      tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.anisotropy = 4;
      this.textures.set('slogan', tex);
    }
    const geo = new THREE.PlaneGeometry(1, 1);
    const uv = geo.getAttribute('uv');
    const reps = length / SLOGAN_LEN;
    for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * reps);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    // 帯の高さに対して文字が間延びしないよう、1 周期の長さは SLOGAN_LEN に固定してある
    mesh.applyMatrix4(f.mat(lx, ly, lz, length, height, 1));
    this.labels.push(mesh);
  }

  // -------------------------------------------------------------------------

  /** ここまでに置いたものを 1 つのグループにまとめて返す。呼ぶのは最後に一度だけ */
  build(): THREE.Group {
    // 商品は上限を超える分を間引く（どれを残すかは固定の乱数で決め、全クライアントで同じにする）
    const total = this.productGroups.reduce((n, g) => n + g.tris, 0);
    const keep = Math.min(1, PRODUCT_TRI_BUDGET / Math.max(1, total));
    const rng = mulberry32(0x7a11c0de);
    for (const g of this.productGroups) {
      if (keep < 1 && rng() >= keep) continue;
      for (const m of g.matrices) this.batch.add(g.id, m);
    }
    this.productGroups = [];
    const group = this.batch.build();
    for (const l of this.labels) group.add(l);
    this.labels = [];
    return group;
  }
}
