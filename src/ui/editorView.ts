import * as THREE from 'three';
import { COLORS, CONFIG } from '../config';
import {
  occluderCells,
  stageOrigin,
  toStageDef,
  watchedFaces,
  type CustomCam,
  type CustomShelf,
  type CustomStageData,
} from '../game/customStage';
import { disposeObject } from '../game/game';
import { paletteVersion } from '../game/modulePalette';
import { GONDOLA_H, ISLAND_H } from '../game/stages';
import { buildWorld, CAM_HFOV_DEG, CAM_RANGE, CAM_Y, castRay } from '../game/world';

/** top=真上（平行投影。マス目に正確に置ける） / tilt=斜め（ゲームの観戦と同じ角度の見下ろし） */
export type ViewMode = 'top' | 'tilt';

/** 商品の割り当て（おまかせの棚の料金帯の色）を決める seed。エディタでは固定にして、編集のたびに色が変わらないようにする */
const EDITOR_SEED = 1;
const FOV_RAYS = 72;
/** 天面の帯を、天板（厚みがある）より上に浮かせる高さ */
const TOP_LIFT = 0.12;
/** カメラに映る盗める面のハイライトの色 */
const WATCH_COLOR = 0xff0a2a;
/** カメラの視野（床の扇形）の色。床のタイルと「映る面」がどちらも赤なので、見分けがつく青にしている */
const FOV_COLOR = 0x1479ff;

/** 棚（小物を含む）の見た目のおおよその高さ。選択枠・当たり判定・ハイライトに使う */
export function shelfHeight(s: Pick<CustomShelf, 'low' | 'kind'>): number {
  if (s.kind === 'register' || s.kind === 'basket') return 0.9;
  return s.low ? ISLAND_H : GONDOLA_H;
}

/**
 * ステージエディタの配置ビューの 3D 部分。ゲームと同じ buildWorld（店内モジュール・床・壁・照明）で店内を描き、
 * その上にカメラの視野（床の赤い扇形）と、カメラに映る盗める面（赤い面）を重ねる。
 * 選択枠やハンドルなどの操作用の表示は、editor.ts がこの上の 2D キャンバスに project() で位置を合わせて描く。
 * 描画は必要なときだけ（render を呼んだときだけ）行う
 */
export class EditorView {
  readonly canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 400);
  private persp = new THREE.PerspectiveCamera(CONFIG.followFov, 1, 0.1, 600);
  private mode: ViewMode = 'top';
  private raycaster = new THREE.Raycaster();
  /** カメラ本体・視野・映る面のハイライト（カメラを動かすたびに作り直す。店内より軽い） */
  private camGroup = new THREE.Group();
  private storeKey = '';
  /** 店内を最後に作り直した時刻（performance.now()）。ドラッグ中の作り直しを間引く目安 */
  storeBuiltAt = 0;
  private camKey = '';
  private fitKey = '';
  private w = 1;
  private h = 1;
  /** マス座標の原点（左上）のワールド座標 */
  private ox = 0;
  private oz = 0;
  private tmp = new THREE.Vector3();
  private tmpBox = new THREE.Box3();

  constructor(
    host: HTMLElement,
    /** マス目の外側に空ける余白（マス）。上は出口の表示がある分だけ広い */
    private pad: number,
    private padTop: number,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.canvas = this.renderer.domElement;
    host.prepend(this.canvas);
  }

  get viewMode(): ViewMode {
    return this.mode;
  }

  setViewMode(mode: ViewMode): void {
    this.mode = mode;
    this.fitKey = '';
  }

  /** 表示サイズ（CSS ピクセル）を変える */
  setSize(w: number, h: number): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w === this.w && h === this.h && dpr === this.renderer.getPixelRatio()) return;
    this.w = Math.max(1, w);
    this.h = Math.max(1, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(this.w, this.h);
    this.fitKey = '';
  }

  private get camera(): THREE.Camera {
    return this.mode === 'top' ? this.ortho : this.persp;
  }

  // ---- ステージの反映 ----

  /**
   * ステージの内容をシーンに反映する（変わった部分だけ作り直す）。cams は表示するカメラ（置いている途中のものを含む）。
   * 店内（棚・床・壁）の作り直しは重いので、allowStore=false のときは見送って true を返す（ドラッグ中の間引き用）
   */
  sync(data: CustomStageData, cams: readonly CustomCam[], showFov: boolean, allowStore = true): boolean {
    const storeKey = JSON.stringify([data.w, data.h, data.shelves, data.exit, paletteVersion()]);
    let pending = false;
    if (storeKey !== this.storeKey) {
      if (allowStore) this.rebuildStore(data, storeKey);
      else pending = true;
    }
    const camKey = `${storeKey}|${JSON.stringify(cams)}|${showFov}`;
    if (camKey !== this.camKey) {
      this.camKey = camKey;
      this.rebuildCams(data, cams, showFov);
    }
    const fitKey = `${data.w}x${data.h}|${this.w}x${this.h}|${this.mode}`;
    if (fitKey !== this.fitKey) {
      this.fitKey = fitKey;
      this.fit(data);
    }
    return pending;
  }

  private rebuildStore(data: CustomStageData, key: string): void {
    this.storeKey = key;
    this.scene.remove(this.camGroup);
    this.disposeTree(this.scene, false);
    this.scene.clear();
    const { ox, oz } = stageOrigin(data);
    this.ox = ox;
    this.oz = oz;
    try {
      // カメラはこちらで描く（視野の表示がゲームと違う・向きを変えるたびに店内を作り直さないため）
      buildWorld(this.scene, EDITOR_SEED, toStageDef({ ...data, cams: [] }, '__editor'));
    } catch (e) {
      // 編集途中の成立していないステージでも、エディタ自体は止めない
      console.warn('エディタの3D表示を作れませんでした', e);
    }
    this.scene.add(this.majorGrid(data));
    this.scene.add(this.camGroup);
    this.storeBuiltAt = performance.now();
  }

  /** 5マスごとの線（1マスごとの境目は床の市松模様で分かる） */
  private majorGrid(data: CustomStageData): THREE.LineSegments {
    const pts: number[] = [];
    const y = 0.015;
    for (let x = 5; x < data.w; x += 5) pts.push(this.ox + x, y, this.oz, this.ox + x, y, this.oz + data.h);
    for (let z = 5; z < data.h; z += 5) pts.push(this.ox, y, this.oz + z, this.ox + data.w, y, this.oz + z);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x10131a, transparent: true, opacity: 0.55 }));
  }

  private rebuildCams(data: CustomStageData, cams: readonly CustomCam[], showFov: boolean): void {
    this.disposeTree(this.camGroup, true);
    this.camGroup.clear();
    const { ox, oz } = stageOrigin(data);
    const ballGeo = new THREE.SphereGeometry(0.35, 16, 12);
    const poleGeo = new THREE.CylinderGeometry(0.06, 0.06, CAM_Y, 8);
    const ballMat = new THREE.MeshStandardMaterial({ color: COLORS.camera });
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x555555 });
    const occluders = occluderCells(data);
    const half = ((CAM_HFOV_DEG / 2) * Math.PI) / 180;
    cams.forEach((cam, i) => {
      // 本体（ゲームと同じ: ポールの上の赤い球）
      const ball = new THREE.Mesh(ballGeo, ballMat);
      ball.position.set(ox + cam.x, CAM_Y, oz + cam.y);
      const pole = new THREE.Mesh(poleGeo, poleMat);
      pole.position.set(ox + cam.x, CAM_Y / 2, oz + cam.y);
      this.camGroup.add(ball, pole);
      if (!showFov || (cam.ax === cam.x && cam.ay === cam.y)) return;
      // 視野（棚・壁で遮られた実効範囲。world.ts の床ハイライトと同じ形）
      const angle = Math.atan2(cam.ay - cam.y, cam.ax - cam.x);
      const shape = new THREE.Shape();
      shape.moveTo(ox + cam.x, -(oz + cam.y)); // 床（rotation.x=-π/2）ではローカル y → ワールド -z
      for (let r = 0; r <= FOV_RAYS; r++) {
        const a = angle - half + (2 * half * r) / FOV_RAYS;
        const dist = castRay(cam.x, cam.y, Math.cos(a), Math.sin(a), CAM_RANGE, occluders);
        shape.lineTo(ox + cam.x + Math.cos(a) * dist, -(oz + cam.y + Math.sin(a) * dist));
      }
      const fan = new THREE.Mesh(
        new THREE.ShapeGeometry(shape),
        new THREE.MeshBasicMaterial({ color: FOV_COLOR, transparent: true, opacity: 0.26, depthWrite: false }),
      );
      fan.rotation.x = -Math.PI / 2;
      fan.position.y = 0.02 + i * 0.002; // 重なりのちらつきを避ける
      fan.renderOrder = 1;
      this.camGroup.add(fan);
    });
    if (!showFov) return;

    // カメラに映る盗める面: 棚の面に赤い板を立て、天面のその辺にも帯を引く（真上から見ても分かるように）
    // 面の板は並んだ商品が透けて見える濃さ、天面の帯ははっきり見える濃さにする
    const wallMat = new THREE.MeshBasicMaterial({
      color: WATCH_COLOR,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const stripMat = new THREE.MeshBasicMaterial({ color: WATCH_COLOR, transparent: true, opacity: 0.9, depthWrite: false });
    const STRIP = 0.28;
    for (const f of watchedFaces(data, cams)) {
      const horizontal = f.side === 'n' || f.side === 's';
      const out = f.side === 'n' || f.side === 'w' ? -1 : 1;
      const len = horizontal ? f.x1 - f.x0 : f.y1 - f.y0;
      const H = shelfHeight(data.shelves[f.shelf]);
      const cx = ox + (f.x0 + f.x1) / 2;
      const cz = oz + (f.y0 + f.y1) / 2;
      const wall = new THREE.Mesh(new THREE.PlaneGeometry(len, H), wallMat);
      const strip = new THREE.Mesh(new THREE.PlaneGeometry(horizontal ? len : STRIP, horizontal ? STRIP : len), stripMat);
      strip.rotation.x = -Math.PI / 2;
      if (horizontal) {
        wall.position.set(cx, H / 2, cz + out * 0.04);
        strip.position.set(cx, H + TOP_LIFT, cz - (out * STRIP) / 2);
      } else {
        wall.rotation.y = Math.PI / 2;
        wall.position.set(cx + out * 0.04, H / 2, cz);
        strip.position.set(cx - (out * STRIP) / 2, H + TOP_LIFT, cz);
      }
      wall.renderOrder = strip.renderOrder = 2;
      this.camGroup.add(wall, strip);
    }
  }

  // ---- カメラ ----

  /** ステージ全体（外側の余白込み）が表示領域に収まるようにカメラを合わせる */
  private fit(data: CustomStageData): void {
    const minX = this.ox - this.pad;
    const maxX = this.ox + data.w + this.pad;
    const minZ = this.oz - this.padTop;
    const maxZ = this.oz + data.h + this.pad;
    const cx = (minX + maxX) / 2;
    const cz = (minZ + maxZ) / 2;
    if (this.mode === 'top') {
      const scale = Math.min(this.w / (maxX - minX), this.h / (maxZ - minZ));
      const hw = this.w / scale / 2;
      const hh = this.h / scale / 2;
      this.ortho.left = -hw;
      this.ortho.right = hw;
      this.ortho.top = hh;
      this.ortho.bottom = -hh;
      this.ortho.up.set(0, 0, -1); // 奥（-z）を画面の上にする
      this.ortho.position.set(cx, 100, cz);
      this.ortho.lookAt(cx, 0, cz);
      this.ortho.updateProjectionMatrix();
      this.ortho.updateMatrixWorld(true);
      return;
    }
    // ゲームの観戦（game.ts の俯瞰）と同じ角度。距離は、余白込みの範囲が画面に収まるところまで寄せる
    const cam = this.persp;
    cam.aspect = this.w / this.h;
    cam.updateProjectionMatrix();
    const dir = this.tmp.set(0, 36, 18).normalize().clone();
    const corners: THREE.Vector3[] = [];
    for (const x of [minX, maxX]) for (const z of [minZ, maxZ]) for (const y of [0, 2.6]) corners.push(new THREE.Vector3(x, y, z));
    let look = cz; // 注視点の z
    const fits = (dist: number): boolean => {
      cam.position.set(cx, 0, look).addScaledVector(dir, dist);
      cam.lookAt(cx, 0, look);
      cam.updateMatrixWorld(true);
      return corners.every((c) => {
        const p = this.tmp.copy(c).project(cam);
        return Math.abs(p.x) <= 0.98 && Math.abs(p.y) <= 0.98 && p.z < 1;
      });
    };
    const fitDist = (): void => {
      let lo = 2;
      let hi = 400;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) / 2;
        if (fits(mid)) hi = mid;
        else lo = mid;
      }
      fits(hi);
    };
    fitDist();
    // 手前ほど大きく映るので、そのままだと店が画面の上に寄る。映った範囲が上下の中央に来るよう、注視点を前後にずらして合わせ直す
    for (let pass = 0; pass < 4; pass++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const c of corners) {
        const y = this.tmp.copy(c).project(cam).y;
        lo = Math.min(lo, y);
        hi = Math.max(hi, y);
      }
      const y0 = this.tmp.set(cx, 0, look).project(cam).y;
      const perZ = this.tmp.set(cx, 0, look + 1).project(cam).y - y0;
      if (Math.abs(perZ) < 1e-6) break;
      look += (lo + hi) / 2 / perZ;
      fitDist();
    }
  }

  /** マス座標 (x, y)・高さ h の点の、表示上の位置（CSS ピクセル。左上が原点） */
  project(x: number, y: number, h = 0): { x: number; y: number } {
    const p = this.tmp.set(this.ox + x, h, this.oz + y).project(this.camera);
    return { x: ((p.x + 1) / 2) * this.w, y: ((1 - p.y) / 2) * this.h };
  }

  /** 店の中央あたりでの、1 マスの表示上の大きさ（CSS ピクセル）。つかめる範囲や文字の大きさの目安 */
  pxPerCell(data: CustomStageData): number {
    const a = this.project(data.w / 2, data.h / 2);
    const ax = a.x;
    const ay = a.y;
    const b = this.project(data.w / 2 + 1, data.h / 2);
    return Math.max(1, Math.hypot(b.x - ax, b.y - ay));
  }

  private setRay(px: number, py: number): THREE.Ray {
    this.raycaster.setFromCamera(new THREE.Vector2((px / this.w) * 2 - 1, -(py / this.h) * 2 + 1), this.camera);
    return this.raycaster.ray;
  }

  /** 表示上の位置（CSS ピクセル）の下にある床の点（マス座標）。床に当たらなければ null */
  floorPoint(px: number, py: number): { x: number; y: number } | null {
    const ray = this.setRay(px, py);
    if (ray.direction.y >= -1e-6) return null;
    const t = -ray.origin.y / ray.direction.y;
    return { x: ray.origin.x + ray.direction.x * t - this.ox, y: ray.origin.z + ray.direction.z * t - this.oz };
  }

  /** 表示上の位置の下に見えている棚（data.shelves のインデックス。無ければ -1）。斜めの視点では棚の側面・天面にも当たる */
  pickShelf(px: number, py: number, data: CustomStageData): number {
    const ray = this.setRay(px, py);
    let best = -1;
    let bestD = Infinity;
    data.shelves.forEach((s, i) => {
      this.tmpBox.min.set(this.ox + s.x, 0, this.oz + s.y);
      this.tmpBox.max.set(this.ox + s.x + s.w, shelfHeight(s), this.oz + s.y + s.h);
      const hit = ray.intersectBox(this.tmpBox, this.tmp);
      if (!hit) return;
      const d = hit.distanceToSquared(ray.origin);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }

  // ---- 破棄 ----

  /**
   * シーンの一部を破棄する。店内モジュール（InstancedMesh）のジオメトリ・マテリアルはモジュール集と共有なので、
   * 作り直しのたびには破棄しない（shared=false ではインスタンスのバッファだけ解放する）。
   * shared=true は共有分も解放する（次に描く画面で作り直される。この画面を閉じるとき用）
   */
  private disposeTree(root: THREE.Object3D, shared: boolean): void {
    root.traverse((o) => {
      if (!shared && o instanceof THREE.InstancedMesh) o.dispose();
      else if (o instanceof THREE.LineSegments) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      } else disposeObject(o);
    });
  }

  /** リソース解放（Three.js 資源・DOM） */
  dispose(): void {
    this.disposeTree(this.scene, true);
    this.scene.clear();
    this.camGroup.clear();
    this.renderer.dispose();
    this.canvas.remove();
  }
}
