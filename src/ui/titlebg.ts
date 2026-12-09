import * as THREE from 'three';
import { DEFAULT_STAGE_ID, getStage } from '../game/stages';
import { buildWorld, UPPER_LAYER } from '../game/world';

/** カメラが店の端から端まで横切るのにかかる秒数（往復で倍） */
const SWEEP_SEC = 26;
/** 商品配置の seed。タイトルは毎回同じ売り場を見せる */
const SEED = 1;
/** 網点の間隔（CSSピクセル） */
const DOT_CELL = 6;

/**
 * 網点（ハーフトーン）のフィルター。売り場の映像そのものを、斜め45°に並んだ色つきの点に刷り直す。
 * 点の大きさはその場所の暗さで決まり（暗いほど大きい）、点の間は同じ色を紙の色に寄せた淡い地にする。
 */
const HALFTONE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;
const HALFTONE_FRAG = /* glsl */ `
  uniform sampler2D tScene;
  uniform vec2 uRes;
  uniform float uCell;
  varying vec2 vUv;
  const vec3 PAPER = vec3(1.0, 0.94, 0.80);
  const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
  vec3 vivid(vec3 c, float k) {
    return clamp(mix(vec3(dot(c, LUMA)), c, k), 0.0, 1.0);
  }
  void main() {
    const float S = 0.70710678;
    mat2 rot = mat2(S, -S, S, S);
    vec2 q = rot * (vUv * uRes) / uCell;
    vec2 cell = floor(q) + 0.5;
    vec2 centerUv = (transpose(rot) * (cell * uCell)) / uRes;
    vec3 c = texture2D(tScene, centerUv).rgb;
    vec3 here = texture2D(tScene, vUv).rgb;
    float ink = 1.0 - dot(c, LUMA);
    float r = 0.10 + 0.34 * sqrt(clamp(ink, 0.0, 1.0));
    float aa = 0.75 / uCell;
    float m = 1.0 - smoothstep(r - aa, r + aa, length(q - cell));
    vec3 base = mix(vivid(here, 1.1), PAPER, 0.58);
    vec3 dotCol = mix(vivid(c, 1.35), PAPER, 0.18);
    gl_FragColor = vec4(mix(base, dotCol, m), 1.0);
    #include <colorspace_fragment>
  }
`;

/**
 * タイトル画面の背景。ゲームと同じ売り場（ステージ）だけを組み立てて、ターン開始前のフィールドインサートと同じ
 * 俯瞰（より売り場に寄せたもの）で、ゆっくり左右に行き来しながら見せる。ネズミや一般客は置かない。
 * 映像は網点（ハーフトーン）のフィルターを通して出す。
 * 前面のロゴとボタンは DOM で重ねる。
 */
export class TitleBackdrop {
  readonly el: HTMLDivElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 300);
  private from = new THREE.Vector3();
  private to = new THREE.Vector3();
  private look = new THREE.Vector3();
  /** 売り場をいったんここに描いてから、網点のフィルターを通して画面に出す */
  private target = new THREE.WebGLRenderTarget(1, 1, { samples: 4 });
  private postScene = new THREE.Scene();
  private postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private postMat = new THREE.ShaderMaterial({
    uniforms: {
      tScene: { value: null },
      uRes: { value: new THREE.Vector2(1, 1) },
      uCell: { value: DOT_CELL },
    },
    vertexShader: HALFTONE_VERT,
    fragmentShader: HALFTONE_FRAG,
    depthTest: false,
    depthWrite: false,
  });
  private raf = 0;
  private disposed = false;
  private last = performance.now();
  private t = 0;
  private sizeW = 0;
  private sizeH = 0;

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'title-bg';
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.el.appendChild(this.renderer.domElement);

    const stage = getStage(DEFAULT_STAGE_ID);
    buildWorld(this.scene, SEED, stage);
    this.camera.layers.enable(UPPER_LAYER);

    this.postMat.uniforms.tScene.value = this.target.texture;
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.postMat);
    quad.frustumCulled = false;
    this.postScene.add(quad);

    // game.ts のフィールドインサート（1カット目）と同じ向きの構図を、売り場に寄せたもの:
    // 店の手前上空を横切りながら中央を見る
    const r = stage.floors[0].rect;
    const cx = (r.minX + r.maxX) / 2;
    const cz = (r.minZ + r.maxZ) / 2;
    const w = r.maxX - r.minX;
    const d = r.maxZ - r.minZ;
    const topY = stage.floors[stage.floors.length - 1].y;
    const h = Math.max(w, d) * 0.3 + topY;
    this.from.set(cx - w * 0.3, h, cz + d * 0.5);
    this.to.set(cx + w * 0.3, h, cz + d * 0.5);
    this.look.set(cx, 0, cz - d * 0.05);

    this.raf = requestAnimationFrame(this.loop);
  }

  private loop = (): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.t += dt;
    const w = this.el.clientWidth || window.innerWidth;
    const h = this.el.clientHeight || window.innerHeight;
    // canvas は CSS で 100% に伸ばしてあるので、clientWidth ではなく前回設定した大きさと比べる
    if (w !== this.sizeW || h !== this.sizeH) {
      this.sizeW = w;
      this.sizeH = h;
      this.renderer.setSize(w, h, false);
      const pr = this.renderer.getPixelRatio();
      this.target.setSize(Math.round(w * pr), Math.round(h * pr));
      this.postMat.uniforms.uRes.value.set(Math.round(w * pr), Math.round(h * pr));
      this.postMat.uniforms.uCell.value = DOT_CELL * pr;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    // 端で折り返す往復（端では減速する）
    const k = (1 - Math.cos((this.t / SWEEP_SEC) * Math.PI)) / 2;
    this.camera.position.lerpVectors(this.from, this.to, k);
    this.camera.lookAt(this.look);
    this.renderer.setRenderTarget(this.target);
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.postScene, this.postCam);
  };

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.scene.traverse(disposeObject);
    this.scene.clear();
    this.postScene.traverse(disposeObject);
    this.postScene.clear();
    this.target.dispose();
    this.renderer.dispose();
    this.el.remove();
  }
}

/** メッシュ・スプライトのGPU資源を解放する（game.ts の disposeObject と同じ） */
function disposeObject(obj: THREE.Object3D): void {
  if (obj instanceof THREE.Mesh) {
    if (obj instanceof THREE.InstancedMesh) obj.dispose();
    obj.geometry.dispose();
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      (m as THREE.MeshStandardMaterial).map?.dispose();
      m.dispose();
    }
  } else if (obj instanceof THREE.Sprite) {
    obj.material.map?.dispose();
    obj.material.dispose();
  }
}
