# store_modules.blend（店内モジュール集）からゲーム用のデータを書き出す。
#
#   /Applications/Blender.app/Contents/MacOS/Blender -b docs/store_modules.blend --python docs/store_modules_export.py
#
# 出力: src/assets/store_modules.glb
# 書き出したら、ゲームのタイトル画面 →「モジュール一覧」で全モジュールと組み立て例を確認できる。
#
# Blender 側の約束（モジュールを差し替えるときはこれを守る）:
#   - `Modules` コレクションの直下（親なし）のメッシュオブジェクト 1 つが 1 モジュール。オブジェクト名がモジュールID
#     （ゲームのコード src/game/storeModules.ts が同じIDで参照する。IDの一覧と使われ方は「モジュール一覧」に出る）
#   - オブジェクトの置き場所（ロケーション）は自由。形状はオブジェクトの原点が基準で、回転・スケールは書き出し時に適用される
#   - 向き: 手前（お客さんが立つ側）が -Y、上が +Z、幅が X。単位はメートル（ゲームの 1 マス = 1m）
#   - 原点: 棚スパン・看板は「背面・床・幅の中央」、小物と平台は「床・中央」、商品は「手前・底・幅の中央」（奥へ +Y に伸びる）
#   - マテリアル:
#       `M_tier`      … 料金帯の色（金・銀・銅・水色）にゲーム側で塗られる面
#       画像テクスチャ付き（M_tex_grid / M_tex_strip など）… テクスチャのまま表示
#       それ以外       … ベースカラーの単色（テクスチャ・ノードは無視）
#   - アンカー: モジュールの子にしたエンプティ `<モジュールID>__<名前>`。エンプティの位置・スケール（立方体表示がそのまま範囲）で場所を伝える
#       row0, row1, …  … 商品を並べる段（棚スパン）。X=幅、Y=奥行き、Z=高さ。下の段から順に
#       top            … 商品を載せる面（平台の天板・中央の段）
#       label, label_b … 看板の文字を載せる面。X=幅、Z=高さ、-Y が表
#   - 商品は `prod_<売り場>_<名前>`。売り場は fish / dried / meat / deli / bakery / liquor / drink / dairy / frozen /
#     produce / snack / grocery。オブジェクトを足せばその売り場の棚に並ぶ（コードの変更は不要）
#   - 引き伸ばされるモジュール: 棚スパン・エンドパネル・天板・平台・白帯・出口の梁は、置く棚の大きさに合わせて幅・奥行きが
#     伸縮する（「モジュール一覧」に伸縮の有無が出る）
import os
import bpy

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GLB = os.path.join(ROOT, 'src', 'assets', 'store_modules.glb')

col = bpy.data.collections.get('Modules')
if col is None:
    raise RuntimeError('Modules コレクションがありません')

roots = [o for o in col.objects if o.parent is None and o.type == 'MESH']
if not roots:
    raise RuntimeError('Modules コレクションにモジュール（親なしのメッシュ）がありません')
names = [o.name for o in roots]
if len(set(names)) != len(names):
    raise RuntimeError('モジュールIDが重複しています')

for o in bpy.context.view_layer.objects:
    o.select_set(False)
count = 0
for o in col.objects:
    top = o
    while top.parent is not None:
        top = top.parent
    if top in roots and o.type in ('MESH', 'EMPTY'):
        o.select_set(True)
        count += 1

os.makedirs(os.path.dirname(GLB), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=GLB,
    export_format='GLB',
    use_selection=True,
    export_apply=True,
    export_yup=True,
    export_materials='EXPORT',
    export_animations=False,
    export_texcoords=True,
    export_image_format='AUTO',
)
print('EXPORTED', GLB, len(roots), 'modules', count, 'objects', os.path.getsize(GLB), 'bytes')
