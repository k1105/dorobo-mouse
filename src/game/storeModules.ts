import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import modulesUrl from '../assets/store_modules.glb?url';

/**
 * 店内モジュール（棚の 1 スパン・看板・小物・商品など、売り場を組み立てる部品）。
 * 形状は Blender のモジュール集 docs/store_modules.blend から docs/store_modules_export.py で書き出した
 * src/assets/store_modules.glb。1 オブジェクト = 1 モジュールで、オブジェクト名がここでの ID になる
 * （Blender 側の約束は書き出しスクリプトのコメントを参照）。
 * 組み立て（どのモジュールをどこに置くか）は storeBuild.ts、一覧は ui/moduleCatalog.ts。
 */

/** パーツの塗り方。solid=頂点カラーの単色 / tier=料金帯の色（インスタンスごと） / tex=テクスチャ */
export type PartKind = 'solid' | 'tier' | 'tex';

export interface ModulePart {
  kind: PartKind;
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
}

/**
 * モジュールの中で色を変えられる単位（Blender のマテリアル 1 つ分）。配色の上書きは modulePalette.ts が持つ。
 * solid=単色（setModuleSolidColor で塗り替える） / tex=テクスチャ（setModuleTexShift で色相・彩度・明度をずらす） /
 * tier=料金帯の色（モジュールごとではなく、料金帯ごとに決まる）
 */
export interface ModuleColorSlot {
  kind: PartKind;
  /** Blender のマテリアル名 */
  name: string;
  /** Blender で付けた元の色（sRGB の 0xRRGGBB）。tex・tier は 0xffffff */
  base: number;
  /** solid: 元の色（リニア。上書きを外したときに誤差なく戻す） */
  baseColor?: THREE.Color;
  /** solid: 単色パーツのジオメトリの中で、このマテリアルの頂点が占める範囲 [先頭, 個数] */
  ranges?: [number, number][];
  /** tex: このモジュール専用のマテリアル（色のずらし量をユニフォームで持つ） */
  material?: THREE.Material;
}

/** モジュールに付けた目印（商品を並べる段・看板の文字面など）。モジュールのローカル座標 */
export interface ModuleAnchor {
  /** 範囲の中心 */
  pos: THREE.Vector3;
  /** 範囲の大きさ（x=幅, y=高さ, z=奥行き） */
  size: THREE.Vector3;
  /** Y 軸まわりの向き（rad）。0 で表が +z */
  rotY: number;
}

export interface StoreModule {
  id: string;
  parts: ModulePart[];
  box: THREE.Box3;
  size: THREE.Vector3;
  anchors: Record<string, ModuleAnchor>;
  /** 三角形の数 */
  tris: number;
  /** 色を変えられる単位（マテリアルごと） */
  slots: ModuleColorSlot[];
}

/** 単色パーツ共通のマテリアル（色は頂点カラー） */
const solidMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
/** 料金帯パーツ共通のマテリアル（色はインスタンスカラー） */
const tierMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0 });

/**
 * モジュールの面を少しだけ自発光させる（面の色の SELF_LIT 倍を足す）。
 * 店内の照明（world.ts）は上からの光が主で、棚の正面や看板のような垂直な面が暗く沈むため、
 * Blender の見本のような明るくフラットな見え方に寄せる
 */
const SELF_LIT = 0.35;
function selfLit(material: THREE.Material): void {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += diffuseColor.rgb * ${SELF_LIT.toFixed(2)};`,
    );
  };
}

/** テクスチャの色をずらす量を入れるユニフォーム（x=色相 0〜1 の回転, y=彩度 -1〜1, z=明度 -1〜1）。material.userData に置く */
const HSL_UNIFORM = 'hslShift';

/**
 * テクスチャのパーツ用: selfLit に加えて、テクスチャの色を色相・彩度・明度でずらせるようにする（配色の調整用）。
 * ずらし量が 0 のときは元の色のまま。計算は見た目どおりの sRGB で行う
 */
function selfLitShifted(material: THREE.Material): void {
  const uniform = { value: new THREE.Vector3(0, 0, 0) };
  material.userData[HSL_UNIFORM] = uniform;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uHslShift = uniform;
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec3 uHslShift;
vec3 smRgbToHsl( vec3 c ) {
	float mx = max( c.r, max( c.g, c.b ) );
	float mn = min( c.r, min( c.g, c.b ) );
	float l = ( mx + mn ) * 0.5;
	float d = mx - mn;
	float h = 0.0;
	float s = 0.0;
	if ( d > 1e-5 ) {
		s = d / max( 1e-5, 1.0 - abs( 2.0 * l - 1.0 ) );
		if ( mx == c.r ) h = mod( ( c.g - c.b ) / d, 6.0 );
		else if ( mx == c.g ) h = ( c.b - c.r ) / d + 2.0;
		else h = ( c.r - c.g ) / d + 4.0;
		h /= 6.0;
	}
	return vec3( h, s, l );
}
vec3 smHslToRgb( vec3 hsl ) {
	vec3 k = mod( vec3( 0.0, 8.0, 4.0 ) + hsl.x * 12.0, 12.0 );
	float a = hsl.y * min( hsl.z, 1.0 - hsl.z );
	return hsl.z - a * max( min( min( k - 3.0, 9.0 - k ), vec3( 1.0 ) ), vec3( -1.0 ) );
}`,
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
	if ( dot( abs( uHslShift ), vec3( 1.0 ) ) > 1e-4 ) {
		vec3 smHsl = smRgbToHsl( pow( max( diffuseColor.rgb, vec3( 0.0 ) ), vec3( 1.0 / 2.2 ) ) );
		smHsl.x = fract( smHsl.x + uHslShift.x );
		smHsl.y = clamp( smHsl.y * ( 1.0 + uHslShift.y ), 0.0, 1.0 );
		smHsl.z = uHslShift.z > 0.0 ? mix( smHsl.z, 1.0, uHslShift.z ) : smHsl.z * ( 1.0 + uHslShift.z );
		diffuseColor.rgb = pow( smHslToRgb( smHsl ), vec3( 2.2 ) );
	}`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += diffuseColor.rgb * ${SELF_LIT.toFixed(2)};`,
      );
  };
}
selfLit(solidMat);
selfLit(tierMat);

let lib: Map<string, StoreModule> | null = null;

/**
 * 1×1×1 の箱（Blender には無いコード製のモジュール）。棚の芯や背板など、形を作るほどでもない詰め物に使う。
 * 色は add の tier 引数で決まる。`_` で始まる ID は一覧に出さない
 */
export const BOX_MODULE = '_box';

/** Blender のマテリアル名: この名前の面は料金帯の色になる */
const TIER_MATERIAL = 'M_tier';

function plainGeometry(src: THREE.BufferGeometry, matrix: THREE.Matrix4, withUv: boolean): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', src.getAttribute('position').clone());
  const normal = src.getAttribute('normal');
  if (normal) geo.setAttribute('normal', normal.clone());
  const uv = src.getAttribute('uv');
  if (withUv && uv) geo.setAttribute('uv', uv.clone());
  const count = geo.getAttribute('position').count;
  const index = src.getIndex();
  // まとめる（mergeGeometries）には全部インデックス付きに揃える必要がある
  geo.setIndex(index ? index.clone() : Array.from({ length: count }, (_, i) => i));
  if (!normal) geo.computeVertexNormals();
  geo.applyMatrix4(matrix);
  return geo;
}

function merge(geos: THREE.BufferGeometry[], id: string): THREE.BufferGeometry {
  const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos);
  if (!merged) throw new Error(`store_modules.glb: ${id} のパーツをまとめられません`);
  if (geos.length > 1) for (const g of geos) g.dispose();
  return merged;
}

/**
 * モジュール集（src/assets/store_modules.glb）を読み込む。起動時に一度だけ呼ぶ。
 * マテリアルごとに分かれたメッシュを、塗り方（単色・料金帯・テクスチャ）ごとに 1 ジオメトリへまとめる
 */
export async function loadStoreModules(): Promise<void> {
  const gltf = await new GLTFLoader().loadAsync(modulesUrl);
  gltf.scene.updateMatrixWorld(true);
  const out = new Map<string, StoreModule>();
  const inv = new THREE.Matrix4();
  const rel = new THREE.Matrix4();
  const color = new THREE.Color();
  for (const node of gltf.scene.children) {
    // GLTFLoader はノード名を重複しないよう書き換えることがあるので、元の名前（userData.name）を使う
    const id = (node.userData.name as string | undefined) ?? node.name;
    if (!id) continue;
    inv.copy(node.matrixWorld).invert();
    const solid: THREE.BufferGeometry[] = [];
    /** solid に積んだ順の、マテリアル名・色・頂点数（まとめた後の頂点の範囲を出すため） */
    const solidRuns: { name: string; color: THREE.Color; count: number }[] = [];
    const tier: THREE.BufferGeometry[] = [];
    const tex = new Map<THREE.Material, THREE.BufferGeometry[]>();
    const anchors: Record<string, ModuleAnchor> = {};
    node.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        rel.multiplyMatrices(inv, o.matrixWorld);
        const material = (Array.isArray(o.material) ? o.material[0] : o.material) as THREE.MeshStandardMaterial;
        if (material.name === TIER_MATERIAL) {
          tier.push(plainGeometry(o.geometry, rel, false));
        } else if (material.map) {
          const list = tex.get(material) ?? [];
          list.push(plainGeometry(o.geometry, rel, true));
          tex.set(material, list);
        } else {
          const geo = plainGeometry(o.geometry, rel, false);
          color.copy(material.color);
          const n = geo.getAttribute('position').count;
          const colors = new Float32Array(n * 3);
          for (let i = 0; i < n; i++) color.toArray(colors, i * 3);
          geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
          solid.push(geo);
          solidRuns.push({ name: material.name, color: material.color.clone(), count: n });
        }
        return;
      }
      const name = (o.userData.name as string | undefined) ?? o.name;
      if (o !== node && name.startsWith(`${id}__`)) {
        // アンカー（エンプティ）。モジュール直下に置く約束なので、ローカルの位置・スケール・回転がそのまま使える
        anchors[name.slice(id.length + 2)] = {
          pos: o.position.clone(),
          size: new THREE.Vector3(Math.abs(o.scale.x), Math.abs(o.scale.y), Math.abs(o.scale.z)),
          rotY: new THREE.Euler().setFromQuaternion(o.quaternion, 'YXZ').y,
        };
      }
    });
    const parts: ModulePart[] = [];
    const slots: ModuleColorSlot[] = [];
    if (solid.length > 0) {
      parts.push({ kind: 'solid', geometry: merge(solid, id), material: solidMat });
      // まとめたジオメトリの頂点は積んだ順に並ぶので、マテリアルごとの範囲が分かる
      let start = 0;
      for (const run of solidRuns) {
        let slot = slots.find((s) => s.kind === 'solid' && s.name === run.name);
        if (!slot) {
          slot = { kind: 'solid', name: run.name, base: run.color.getHex(), baseColor: run.color, ranges: [] };
          slots.push(slot);
        }
        slot.ranges!.push([start, run.count]);
        start += run.count;
      }
    }
    if (tier.length > 0) {
      parts.push({ kind: 'tier', geometry: merge(tier, id), material: tierMat });
      slots.push({ kind: 'tier', name: TIER_MATERIAL, base: 0xffffff });
    }
    for (const [material, geos] of tex) {
      // テクスチャは他のモジュールと共有したまま、マテリアルだけモジュールごとに持つ（色のずらし量を別々に持てるように）
      const own = (material as THREE.MeshStandardMaterial).clone();
      own.roughness = 0.85;
      own.metalness = 0;
      selfLitShifted(own);
      parts.push({ kind: 'tex', geometry: merge(geos, id), material: own });
      slots.push({ kind: 'tex', name: material.name, base: 0xffffff, material: own });
    }
    if (parts.length === 0) continue;
    const box = new THREE.Box3();
    let tris = 0;
    for (const p of parts) {
      p.geometry.computeBoundingBox();
      box.union(p.geometry.boundingBox!);
      tris += (p.geometry.getIndex()?.count ?? 0) / 3;
    }
    out.set(id, { id, parts, box, size: box.getSize(new THREE.Vector3()), anchors, tris, slots });
  }
  // 詰め物用の箱（コード製）。原点は底面の中心で、色はインスタンスカラー
  const boxGeo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  boxGeo.deleteAttribute('uv');
  boxGeo.computeBoundingBox();
  out.set(BOX_MODULE, {
    id: BOX_MODULE,
    parts: [{ kind: 'tier', geometry: boxGeo, material: tierMat }],
    box: boxGeo.boundingBox!.clone(),
    size: new THREE.Vector3(1, 1, 1),
    anchors: {},
    tris: 12,
    slots: [],
  });
  lib = out;
}

/** モジュール集を読み込み済みか（読み込めなかったときは、従来の箱の表示にフォールバックする） */
export function storeModulesReady(): boolean {
  return lib !== null;
}

/** ID からモジュールを引く。無ければ undefined（Blender 側で消した・名前を変えたとき） */
export function storeModule(id: string): StoreModule | undefined {
  return lib?.get(id);
}

/** 読み込んだ全モジュール（Blender のファイル内の順） */
export function allStoreModules(): StoreModule[] {
  return lib ? [...lib.values()] : [];
}

const tmpColor = new THREE.Color();

/**
 * モジュールの単色スロットを塗り替える（color は sRGB の 0xRRGGBB。null で Blender の元の色に戻す）。
 * ジオメトリは全部の棚で共有しているので、もう置いてあるものも含めてその場で色が変わる
 */
export function setModuleSolidColor(mod: StoreModule, slotName: string, color: number | null): void {
  const slot = mod.slots.find((s) => s.kind === 'solid' && s.name === slotName);
  const attr = mod.parts.find((p) => p.kind === 'solid')?.geometry.getAttribute('color');
  if (!slot?.ranges || !slot.baseColor || !attr) return;
  if (color === null) tmpColor.copy(slot.baseColor);
  else tmpColor.setHex(color);
  for (const [start, count] of slot.ranges) {
    for (let i = start; i < start + count; i++) attr.setXYZ(i, tmpColor.r, tmpColor.g, tmpColor.b);
  }
  attr.needsUpdate = true;
}

/**
 * モジュールのテクスチャのスロットの色をずらす。h=色相の回転（度。-180〜180）, s=彩度, l=明度（どちらも -1〜1。0 で元のまま）
 */
export function setModuleTexShift(mod: StoreModule, slotName: string, h: number, s: number, l: number): void {
  const slot = mod.slots.find((x) => x.kind === 'tex' && x.name === slotName);
  const uniform = slot?.material?.userData[HSL_UNIFORM] as { value: THREE.Vector3 } | undefined;
  uniform?.value.set((((h / 360) % 1) + 1) % 1, s, l);
}

/** 商品モジュールの ID の接頭辞（`prod_<売り場>_<名前>`） */
export const PRODUCT_PREFIX = 'prod_';

/** 売り場 cat の商品モジュール */
export function productModules(cat: string): StoreModule[] {
  const prefix = `${PRODUCT_PREFIX}${cat}_`;
  return allStoreModules().filter((m) => m.id.startsWith(prefix));
}

/**
 * モジュールを 1 つだけ普通のメッシュとして作る（一覧表示など、数が少ない場面用）。
 * tier は料金帯パーツの色。ジオメトリとテクスチャは共有なので、破棄するのは返り値の中のマテリアルのうち
 * userData.owned が付いたもの（料金帯パーツ用に複製した分）だけにする
 */
export function moduleObject(mod: StoreModule, tier = 0xffffff): THREE.Group {
  const group = new THREE.Group();
  for (const p of mod.parts) {
    let material = p.material;
    if (p.kind === 'tier') {
      material = new THREE.MeshStandardMaterial({ color: tier, roughness: 0.85, metalness: 0 });
      selfLit(material);
      material.userData.owned = true;
    }
    group.add(new THREE.Mesh(p.geometry, material));
  }
  return group;
}

/**
 * 同じモジュールをたくさん置くための入れ物。add で置き場所をためて、build で
 * モジュールのパーツごとに 1 つの InstancedMesh にまとめる（描画回数を棚・商品の数に比例させない）。
 * ジオメトリ・マテリアルはモジュール集と共有する（dispose しても次に描くときに作り直される）
 */
export class ModuleBatch {
  private items = new Map<string, { matrices: THREE.Matrix4[]; tiers: number[] }>();

  /** matrix の位置・向き・大きさでモジュールを 1 つ置く。tier は料金帯パーツの色。無いモジュールは黙って飛ばす */
  add(id: string, matrix: THREE.Matrix4, tier = 0xffffff): void {
    if (!lib?.has(id)) return;
    let e = this.items.get(id);
    if (!e) {
      e = { matrices: [], tiers: [] };
      this.items.set(id, e);
    }
    e.matrices.push(matrix.clone());
    e.tiers.push(tier);
  }

  /** 置いた数と、その三角形の合計（負荷の目安） */
  stats(): { instances: number; tris: number } {
    let instances = 0;
    let tris = 0;
    for (const [id, e] of this.items) {
      instances += e.matrices.length;
      tris += e.matrices.length * (lib?.get(id)?.tris ?? 0);
    }
    return { instances, tris };
  }

  build(): THREE.Group {
    const group = new THREE.Group();
    const color = new THREE.Color();
    for (const [id, e] of this.items) {
      const mod = lib?.get(id);
      if (!mod) continue;
      for (const p of mod.parts) {
        const mesh = new THREE.InstancedMesh(p.geometry, p.material, e.matrices.length);
        for (let i = 0; i < e.matrices.length; i++) {
          mesh.setMatrixAt(i, e.matrices[i]);
          if (p.kind === 'tier') mesh.setColorAt(i, color.setHex(e.tiers[i]));
        }
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
        mesh.name = id;
        group.add(mesh);
      }
    }
    return group;
  }
}
