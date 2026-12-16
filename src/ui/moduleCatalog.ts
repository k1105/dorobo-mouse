import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PRICE_TIERS } from '../config';
import type { Side } from '../game/stages';
import { StoreBuilder, type DressShelf, type ShelfStyle } from '../game/storeBuild';
import { STORE_CATS, storeCat } from '../game/storeCats';
import { allStoreModules, moduleObject, PRODUCT_PREFIX, type StoreModule } from '../game/storeModules';

/**
 * モジュール一覧。店内モジュール（docs/store_modules.blend → src/assets/store_modules.glb）を全部並べて眺める画面。
 * 左の一覧か 3D 上のモジュールをクリックすると、そのモジュールに寄って ID・大きさ・使われ方を出す。
 * 末尾には、ゲームと同じ組み立てコード（storeBuild.ts）で作った棚の見本も並べる。
 * モジュールを Blender で差し替えた後、ここで見た目と大きさを確かめる。
 */

interface ModuleInfo {
  name: string;
  /** どこでどう使われるか */
  use: string;
  /** 置く棚の大きさに合わせて伸び縮みする向き（無ければ原寸のまま） */
  stretch?: string;
}

/** コードが ID で参照しているモジュール（storeBuild.ts）。ここに無い ID は「その他」に出る */
const INFO: Record<string, ModuleInfo> = {
  gondola_bay: {
    name: 'ゴンドラ棚スパン',
    use: 'ゴンドラ（高い棚）の盗める面に並べる 1 スパン。支柱・棚板・プライスレール・背面の網・台座。row0〜 の段に商品が並ぶ',
    stretch: '幅（棚の長さをスパン数で割る）・奥行き（棚の厚み）',
  },
  wallcase_bay: {
    name: '壁面ケース棚スパン',
    use: '壁面ケースの正面に並べる 1 スパン。row0〜 の段に商品が並ぶ',
    stretch: '幅・奥行き',
  },
  gondola_end: { name: 'ゴンドラ側板', use: 'ゴンドラの端（盗めない面）をふさぐ板。外側にエンド看板が付く', stretch: '奥行き（棚の厚み）' },
  wallcase_end: { name: '壁面ケース側板', use: '壁面ケースの両端の板', stretch: '奥行き' },
  shelf_cap: { name: '天板', use: '高い棚の上にかぶせる板。料金帯の色（金・銀・銅・水色）になる', stretch: '幅・奥行き（棚の大きさ）' },
  island_base: { name: '平台の台', use: '平台の本体。top の面のふちに商品が並ぶ', stretch: '幅・奥行き（平台の大きさ）' },
  island_riser: { name: '平台の中段', use: '平台の中央の一段高い台。料金帯の色になり、top の面に商品が並ぶ', stretch: '幅・奥行き' },
  end_sign: { name: 'エンド看板', use: 'ゴンドラの端の看板。地は料金帯の色。label の面に売り場名が入る', stretch: '全体（棚の厚みが足りないとき縮む）' },
  island_sign: { name: 'ポール看板', use: '平台の中央、または両端がエンド陳列のゴンドラの上に立つ両面看板。label / label_b に売り場名' },
  wall_board: { name: '売り場ボード', use: '壁面ケースの上の看板。label の面に売り場名が入る（約 9m ごとに 1 枚）', stretch: '全体（最大 0.8 倍）' },
  wall_band: { name: '白帯', use: '壁面ケースの上の帯。スローガンの文字が流れる', stretch: '幅（ケースの長さ）' },
  exit_sign: { name: '出口の看板', use: '出口のゲートの上', stretch: '全体（出口が狭いとき縮む）' },
  register: { name: 'レジ台', use: '小物「レジ台」。エディタで描いた矩形に、約 2 マスごとに 1 台', stretch: '幅・奥行き（最大 1.15 倍）' },
  basket_stack: { name: '買い物カゴ', use: '小物「カゴ置き場」。1 マスに 2 山', stretch: '全体（マスに収まらないとき縮む）' },
  exit_post: { name: '出口の柱', use: '出口の両脇' },
  exit_lintel: { name: '出口の梁', use: '出口の柱の上に渡す（長さ 1 で作ってある）', stretch: '幅（出口の幅）' },
};

/** モジュールの表示名と分類（ステージエディタの「色」の一覧でも使う） */
export function describeModule(id: string): { name: string; group: string } {
  if (id.startsWith(PRODUCT_PREFIX)) {
    const [cat, ...rest] = id.slice(PRODUCT_PREFIX.length).split('_');
    const c = storeCat(cat);
    return { name: rest.join('_') || id, group: c ? `商品: ${c.name}` : '商品: その他' };
  }
  const info = INFO[id];
  if (!info) return { name: id, group: 'その他（コードから未使用）' };
  const fixture = /_bay$|_end$|^shelf_cap$|^island_(base|riser)$/.test(id);
  return { name: info.name, group: fixture ? '什器' : /sign|board|band/.test(id) ? '看板' : '小物' };
}

/** 分類の並び順（什器 → 看板 → 小物 → 商品（売り場の順）→ その他） */
export function moduleGroupOrder(): string[] {
  return ['什器', '看板', '小物', ...STORE_CATS.map((c) => `商品: ${c.name}`), '商品: その他', 'その他（コードから未使用）'];
}

interface Entry {
  id: string;
  name: string;
  group: string;
  /** 3D 上の位置（床の中心）と大きさ */
  center: THREE.Vector3;
  size: THREE.Vector3;
  detail: string;
}

const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;
const fmt = (v: number) => v.toFixed(2);

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** 名札（モジュールの上に浮かべるスプライト） */
function nameTag(text: string, height: number): THREE.Sprite {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  const px = 44;
  const font = `700 ${px}px "Hiragino Sans", "Noto Sans JP", sans-serif`;
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + 28;
  canvas.height = 64;
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(16, 19, 26, 0.78)';
  ctx.beginPath();
  ctx.roundRect(0, 4, canvas.width, 56, 14);
  ctx.fill();
  ctx.fillStyle = '#f2f4f8';
  ctx.fillText(text, canvas.width / 2, 34);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set((height * canvas.width) / canvas.height, height, 1);
  sprite.renderOrder = 10;
  return sprite;
}

export class ModuleCatalog {
  private root: HTMLDivElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 400);
  private controls: OrbitControls;
  private raycaster = new THREE.Raycaster();
  private entries: Entry[] = [];
  private pickables: THREE.Object3D[] = [];
  /** 料金帯パーツのマテリアル（色見本の切り替えで塗り直す） */
  private tierMats: THREE.MeshStandardMaterial[] = [];
  /** この画面が作って、この画面が破棄するもの */
  private owned: { dispose(): void }[] = [];
  private selBox: THREE.Box3Helper | null = null;
  private bounds = new THREE.Box3();
  private raf = 0;
  private disposed = false;
  private tier = 0;
  private downAt: { x: number; y: number } | null = null;
  /** カメラの寄り（アニメーション）。t は 0→1 */
  private fly: { fromPos: THREE.Vector3; toPos: THREE.Vector3; fromTarget: THREE.Vector3; toTarget: THREE.Vector3; t: number } | null = null;
  private last = performance.now();

  constructor(
    parent: HTMLElement,
    private onExit: () => void,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'modcat';
    this.root.innerHTML = `
      <div class="mc-top">
        <button class="btn" id="mc-back">← タイトルへ</button>
        <h2 class="mc-title">モジュール一覧</h2>
        <span class="mc-hint">ドラッグで回転・右ドラッグで移動・ホイールで拡大。モジュールをクリックすると寄る</span>
        <span class="mc-tiers">料金帯の色
          ${PRICE_TIERS.map((t, i) => `<button class="mc-tier" data-tier="${i}" title="${t.name}" style="background:${hex(t.color)}"></button>`).join('')}
        </span>
        <button class="btn" id="mc-all">全体を見る</button>
      </div>
      <div class="mc-body">
        <div class="mc-list" id="mc-list"></div>
        <div class="mc-view" id="mc-view"></div>
        <div class="mc-detail" id="mc-detail"></div>
      </div>
    `;
    parent.appendChild(this.root);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    const view = this.q<HTMLDivElement>('#mc-view');
    view.appendChild(this.renderer.domElement);

    this.scene.background = new THREE.Color(0xd7d3cc);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x777777, 1.6));
    const dir = new THREE.DirectionalLight(0xffffff, 1.2);
    dir.position.set(8, 20, 10);
    this.scene.add(dir);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.02;
    this.controls.minDistance = 0.4;
    this.controls.maxDistance = 120;

    this.populate();
    this.renderList();
    this.setTier(0);
    this.select(null);
    this.viewAll(false);

    this.q<HTMLButtonElement>('#mc-back').onclick = () => this.onExit();
    this.q<HTMLButtonElement>('#mc-all').onclick = () => {
      this.select(null);
      this.viewAll(true);
    };
    this.root.querySelectorAll<HTMLButtonElement>('.mc-tier').forEach((b) => {
      b.onclick = () => this.setTier(Number(b.dataset.tier));
    });
    const canvas = this.renderer.domElement;
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointerup', this.onPointerUp);
    this.raf = requestAnimationFrame(this.loop);
  }

  private q<T extends HTMLElement>(sel: string): T {
    return this.root.querySelector<T>(sel)!;
  }

  // ---- 並べる ----

  /** 全モジュールを分類ごとの列に並べ、末尾に組み立て例を置く */
  private populate(): void {
    const mods = allStoreModules().filter((m) => !m.id.startsWith('_'));
    const groups = new Map<string, StoreModule[]>();
    const push = (g: string, m: StoreModule) => groups.set(g, [...(groups.get(g) ?? []), m]);
    for (const m of mods) {
      if (m.id.startsWith(PRODUCT_PREFIX)) {
        const cat = storeCat(m.id.slice(PRODUCT_PREFIX.length).split('_')[0]);
        push(cat ? `商品: ${cat.name}` : '商品: その他', m);
      } else if (INFO[m.id]) {
        const fixture = /_bay$|_end$|^shelf_cap$|^island_(base|riser)$/.test(m.id);
        push(fixture ? '什器' : /sign|board|band/.test(m.id) ? '看板' : '小物', m);
      } else {
        push('その他（コードから未使用）', m);
      }
    }
    // 什器 → 看板 → 小物 → 商品（売り場の順）→ その他
    const order = ['什器', '看板', '小物', ...STORE_CATS.map((c) => `商品: ${c.name}`), '商品: その他', 'その他（コードから未使用）'];
    const names = [...groups.keys()].sort((a, b) => order.indexOf(a) - order.indexOf(b));

    let z = 0;
    for (const g of names) {
      const list = groups.get(g)!;
      const product = g.startsWith('商品');
      const gap = product ? 0.35 : 0.9;
      const tagH = product ? 0.07 : 0.16;
      const depth = Math.max(...list.map((m) => m.size.z));
      const heading = nameTag(g, product ? 0.16 : 0.3);
      heading.center.set(1, 0.5);
      heading.position.set(-0.5, product ? 0.25 : 0.6, z + depth / 2);
      this.scene.add(heading);
      this.ownSprite(heading);
      let x = 0;
      for (const m of list) {
        const obj = moduleObject(m, PRICE_TIERS[0].color);
        // 箱の中心が (x + 幅/2, z + 奥行き/2) に来るように置く
        const cx = x + m.size.x / 2;
        const cz = z + depth / 2;
        obj.position.set(cx - (m.box.min.x + m.box.max.x) / 2, -Math.min(0, m.box.min.y), cz - (m.box.min.z + m.box.max.z) / 2);
        obj.userData.modId = m.id;
        obj.traverse((o) => {
          if (o instanceof THREE.Mesh && o.material.userData.owned) {
            this.tierMats.push(o.material);
            this.owned.push(o.material);
          }
        });
        this.scene.add(obj);
        this.pickables.push(obj);
        const short = product ? m.id.split('_').slice(2).join('_') : m.id;
        const tag = nameTag(short, tagH);
        tag.position.set(cx, Math.max(m.box.max.y, 0) + tagH * 0.9, cz);
        this.scene.add(tag);
        this.ownSprite(tag);
        this.entries.push({
          id: m.id,
          name: INFO[m.id]?.name ?? short,
          group: g,
          center: new THREE.Vector3(cx, 0, cz),
          size: m.size.clone(),
          detail: this.moduleDetail(m),
        });
        x += m.size.x + gap;
      }
      z += depth + (product ? 0.75 : 1.6);
    }
    this.buildExamples(z + 1.5);
    this.bounds.setFromObject(this.scene);
  }

  /** ゲームと同じ組み立てコードで作った見本 */
  private buildExamples(z0: number): void {
    const heading = nameTag('組み立て例（ゲームと同じコードで組んだもの）', 0.3);
    heading.center.set(0, 0.5);
    heading.position.set(0, 0.6, z0 - 1.2);
    this.scene.add(heading);
    this.ownSprite(heading);

    const builder = new StoreBuilder();
    const floor = { minX: -100, maxX: 100, minZ: z0 - 100, maxZ: z0 + 100 };
    // 見本は横に並べ、WRAP を超えたら次の列へ折り返す
    const WRAP = 22;
    let x = 0;
    const next = (w: number) => {
      if (x > 0 && x + w > WRAP) {
        x = 0;
        z0 += 5;
      }
    };
    const shelf = (name: string, note: string, w: number, d: number, style: ShelfStyle, sides: Side[], catId: string, tier: number, label = '') => {
      next(w);
      const rect = { minX: x, maxX: x + w, minZ: z0, maxZ: z0 + d };
      const s: DressShelf = {
        rect,
        y: 0,
        style,
        sides,
        tier: PRICE_TIERS[tier].color,
        cat: storeCat(catId)!,
        label,
        sign: true,
        seed: 1234 + this.entries.length,
        floor,
      };
      builder.shelf(s);
      this.addExample(name, note, rect, style === 'island' ? 2.4 : style === 'wall' ? 3.6 : 2.3);
      x += w + 2;
    };
    shelf('ゴンドラ（6×2マス・両面）', '盗める面が長い 2 面だけ。両端は側板＋エンド看板', 6, 2, 'gondola', ['n', 's'], 'snack', 0);
    shelf('ゴンドラ（5×1マス・4面）', '端も盗める面なのでエンド陳列になり、看板は天板の上のポール看板', 5, 1, 'gondola', ['n', 's', 'e', 'w'], 'drink', 1);
    shelf('ゴンドラ（6×1マス・片面）', '盗める面が 1 つ（奥は盗めない面）。裏は背板だけ', 6, 1, 'gondola', ['s'], 'grocery', 2, 'おかし特売');
    shelf('壁面ケース（8×1マス）', '正面に棚スパン、背中は壁色の背板。上に白帯と売り場ボード', 8, 1, 'wall', ['s'], 'meat', 3);
    shelf('壁面ケース（4×1マス・奥向き）', '正面が奥（出口側）向きのケースは、追従カメラから売り場が隠れないよう看板なし', 4, 1, 'wall', ['n'], 'fish', 0);
    shelf('平台（2×2マス）', '台と中段を矩形に合わせて伸縮。盗める面のふちと中段の上に商品', 2, 2, 'island', ['n', 's', 'e', 'w'], 'produce', 1);
    shelf('平台（3×2マス）', '', 3, 2, 'island', ['n', 's', 'e', 'w'], 'deli', 2);

    const prop = (name: string, note: string, w: number, d: number, kind: 'register' | 'basket') => {
      next(w);
      const rect = { minX: x, maxX: x + w, minZ: z0, maxZ: z0 + d };
      builder.prop(kind, rect, 0);
      this.addExample(name, note, rect, 1.4);
      x += w + 2;
    };
    prop('レジ台（2×1マス）', '小物。通れないが盗めない・視線は通る', 2, 1, 'register');
    prop('カゴ置き場（1×1マス）', '', 1, 1, 'basket');
    next(3);
    builder.exit(x + 1.5, 1.5, z0 + 0.5, 0);
    this.addExample('出口（幅3マス）', '柱の間隔と梁の長さは出口の幅に合わせる', { minX: x, maxX: x + 3, minZ: z0 + 0.3, maxZ: z0 + 0.7 }, 3.3);

    const group = builder.build();
    this.scene.add(group);
    group.traverse((o) => {
      if (o instanceof THREE.InstancedMesh) this.owned.push(o);
      else if (o instanceof THREE.Mesh) {
        // 看板の文字（この画面のために作った板とテクスチャ）
        const mat = o.material as THREE.MeshBasicMaterial;
        if (mat.map) this.owned.push(mat.map);
        this.owned.push(mat, o.geometry);
      }
    });
  }

  private addExample(name: string, note: string, rect: { minX: number; maxX: number; minZ: number; maxZ: number }, h: number): void {
    const cx = (rect.minX + rect.maxX) / 2;
    const cz = (rect.minZ + rect.maxZ) / 2;
    const tag = nameTag(name, 0.2);
    tag.position.set(cx, h + 0.35, cz);
    this.scene.add(tag);
    this.ownSprite(tag);
    this.entries.push({
      id: '',
      name,
      group: '組み立て例',
      center: new THREE.Vector3(cx, 0, cz),
      size: new THREE.Vector3(rect.maxX - rect.minX, h, rect.maxZ - rect.minZ),
      detail: `<p>${esc(note || '矩形の大きさに合わせて組み立てた例')}</p><p class="mc-dim">組み立ての規則は src/game/storeBuild.ts。ステージエディタで描いた棚にも同じ規則が当てはまる</p>`,
    });
  }

  private ownSprite(s: THREE.Sprite): void {
    if (s.material.map) this.owned.push(s.material.map);
    this.owned.push(s.material);
  }

  private moduleDetail(m: StoreModule): string {
    const info = INFO[m.id];
    const product = m.id.startsWith(PRODUCT_PREFIX);
    const kinds = { solid: '単色', tier: '料金帯の色', tex: 'テクスチャ' };
    const parts = [...new Set(m.parts.map((p) => kinds[p.kind]))].join('・');
    const anchors = Object.entries(m.anchors)
      .map(([k, a]) => `<li><b>${esc(k)}</b> ${fmt(a.size.x)}×${fmt(a.size.z)}×${fmt(a.size.y)}m</li>`)
      .join('');
    const use = info?.use ?? (product ? 'この売り場の棚・平台の段に、ほかの商品と混ぜて並ぶ（同じ商品を数個ずつ）' : 'コードからは使われていない（Blender に置いただけのモジュール）');
    return `
      <table class="mc-table">
        <tr><th>ID</th><td><code>${esc(m.id)}</code></td></tr>
        <tr><th>大きさ</th><td>幅 ${fmt(m.size.x)} × 奥行き ${fmt(m.size.z)} × 高さ ${fmt(m.size.y)} m</td></tr>
        <tr><th>三角形</th><td>${m.tris}</td></tr>
        <tr><th>塗り</th><td>${parts}</td></tr>
        <tr><th>伸縮</th><td>${esc(info?.stretch ?? 'なし（原寸のまま置く）')}</td></tr>
      </table>
      <p>${esc(use)}</p>
      ${anchors ? `<p class="mc-sub">アンカー（幅×奥行き×高さ）</p><ul class="mc-anchors">${anchors}</ul>` : ''}
      <p class="mc-dim">差し替え: docs/store_modules.blend の同じ名前のオブジェクトを直して docs/store_modules_export.py で書き出す</p>
    `;
  }

  // ---- 一覧と選択 ----

  private renderList(): void {
    const el = this.q<HTMLDivElement>('#mc-list');
    let html = '';
    let group = '';
    this.entries.forEach((e, i) => {
      if (e.group !== group) {
        group = e.group;
        html += `<h3 class="mc-group">${esc(group)}</h3>`;
      }
      html += `<button class="mc-item" data-i="${i}"><b>${esc(e.name)}</b>${e.id && e.id !== e.name ? `<small>${esc(e.id)}</small>` : ''}</button>`;
    });
    el.innerHTML = html;
    el.querySelectorAll<HTMLButtonElement>('.mc-item').forEach((b) => {
      b.onclick = () => this.select(this.entries[Number(b.dataset.i)], true);
    });
  }

  private select(e: Entry | null, fly = false): void {
    if (this.selBox) {
      this.scene.remove(this.selBox);
      this.selBox.dispose();
      this.selBox = null;
    }
    this.root.querySelectorAll<HTMLButtonElement>('.mc-item').forEach((b) => {
      b.classList.toggle('selected', this.entries[Number(b.dataset.i)] === e);
    });
    const detail = this.q<HTMLDivElement>('#mc-detail');
    if (!e) {
      const mods = allStoreModules().filter((m) => !m.id.startsWith('_'));
      detail.innerHTML = `
        <h3 class="section-title">店内モジュール</h3>
        <p>全 <b>${mods.length}</b> 個（うち商品 ${mods.filter((m) => m.id.startsWith(PRODUCT_PREFIX)).length} 個）。棚・小物・出口はこの部品を並べて組み立てている</p>
        <p class="mc-dim">元データは docs/store_modules.blend（1 オブジェクト = 1 モジュール、名前が ID）。直したら docs/store_modules_export.py で書き出すと、ここと試合の両方に反映される。約束ごと（向き・原点・マテリアル・アンカー）は書き出しスクリプトの先頭のコメントにある</p>
        <p class="mc-dim">商品は <code>prod_売り場_名前</code> のオブジェクトを足すだけで、その売り場の棚に並ぶ</p>
      `;
      return;
    }
    const box = new THREE.Box3(
      new THREE.Vector3(e.center.x - e.size.x / 2, 0, e.center.z - e.size.z / 2),
      new THREE.Vector3(e.center.x + e.size.x / 2, e.size.y, e.center.z + e.size.z / 2),
    ).expandByScalar(0.03);
    this.selBox = new THREE.Box3Helper(box, 0xffb300);
    this.scene.add(this.selBox);
    detail.innerHTML = `<h3 class="section-title">${esc(e.name)}</h3><p class="mc-dim">${esc(e.group)}</p>${e.detail}`;
    this.q<HTMLDivElement>('#mc-list').querySelector('.mc-item.selected')?.scrollIntoView({ block: 'nearest' });
    if (fly) this.flyTo(box);
  }

  private setTier(i: number): void {
    this.tier = i;
    for (const m of this.tierMats) m.color.setHex(PRICE_TIERS[i].color);
    this.root.querySelectorAll<HTMLButtonElement>('.mc-tier').forEach((b) => {
      b.classList.toggle('selected', Number(b.dataset.tier) === this.tier);
    });
  }

  // ---- カメラ ----

  /** box が画面に収まる位置へ、今の向きを保ったまま寄る */
  private flyTo(box: THREE.Box3, animate = true, dirOverride?: THREE.Vector3): void {
    const center = box.getCenter(new THREE.Vector3());
    const radius = box.getSize(new THREE.Vector3()).length() / 2;
    const dist = Math.max(0.6, (radius / Math.sin((this.camera.fov * Math.PI) / 360)) * 1.05);
    const dir = dirOverride ?? this.camera.position.clone().sub(this.controls.target);
    if (dir.lengthSq() < 1e-6) dir.set(0, 0.6, 1);
    dir.normalize();
    // 真横・真上すぎると見づらいので、斜め上から見る角度に寄せる
    if (!dirOverride) {
      dir.y = Math.min(0.75, Math.max(0.3, dir.y));
      dir.normalize();
    }
    const toPos = center.clone().addScaledVector(dir, dist);
    if (!animate) {
      this.camera.position.copy(toPos);
      this.controls.target.copy(center);
      this.fly = null;
      return;
    }
    this.fly = { fromPos: this.camera.position.clone(), toPos, fromTarget: this.controls.target.clone(), toTarget: center, t: 0 };
  }

  private viewAll(animate: boolean): void {
    this.flyTo(this.bounds, animate, new THREE.Vector3(0, 1, 0.75));
  }

  private onPointerDown = (e: PointerEvent): void => {
    this.downAt = { x: e.clientX, y: e.clientY };
    this.fly = null; // 触ったら寄りのアニメーションはやめる
  };

  /** クリック（ドラッグでない）ならモジュールを選ぶ */
  private onPointerUp = (e: PointerEvent): void => {
    const d = this.downAt;
    this.downAt = null;
    if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hit = this.raycaster.intersectObjects(this.pickables, true)[0];
    if (hit) {
      let o: THREE.Object3D | null = hit.object;
      while (o && !o.userData.modId) o = o.parent;
      const entry = this.entries.find((x) => x.id && x.id === o?.userData.modId);
      if (entry) {
        this.select(entry, true);
        return;
      }
    }
    // 組み立て例は床の上の範囲で当てる
    const p = this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
    const ex = p && this.entries.find((x) => !x.id && Math.abs(p.x - x.center.x) < x.size.x / 2 + 0.3 && Math.abs(p.z - x.center.z) < x.size.z / 2 + 0.3);
    if (ex) this.select(ex, true);
  };

  private loop = (): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const view = this.q<HTMLDivElement>('#mc-view');
    const w = view.clientWidth;
    const h = view.clientHeight;
    if (w === 0 || h === 0) return;
    const canvas = this.renderer.domElement;
    if (canvas.clientWidth !== w || canvas.clientHeight !== h) {
      this.renderer.setSize(w, h);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    if (this.fly) {
      const f = this.fly;
      f.t = Math.min(1, f.t + dt / 0.4);
      const k = 1 - Math.pow(1 - f.t, 3);
      this.camera.position.lerpVectors(f.fromPos, f.toPos, k);
      this.controls.target.lerpVectors(f.fromTarget, f.toTarget, k);
      if (f.t >= 1) this.fly = null;
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  /** リソース解放（rAF・イベント・この画面が作った Three.js 資源・DOM）。モジュール集のジオメトリとテクスチャは共有なので触らない */
  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    const canvas = this.renderer.domElement;
    canvas.removeEventListener('pointerdown', this.onPointerDown);
    canvas.removeEventListener('pointerup', this.onPointerUp);
    this.controls.dispose();
    this.selBox?.dispose();
    for (const o of this.owned) o.dispose();
    this.owned = [];
    this.scene.clear();
    this.renderer.dispose();
    this.root.remove();
  }
}
