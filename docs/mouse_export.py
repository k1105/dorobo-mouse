# mouse_variants.blend からゲーム用のデータを書き出す。
#
#   /Applications/Blender.app/Contents/MacOS/Blender -b docs/mouse_variants.blend --python docs/mouse_export.py
#
# 出力:
#   src/assets/mouse.glb     … 形状（Variant_01_* コレクションのオブジェクト）
#   src/avatarPalette.ts     … カラーバリエーション（各 Variant_NN_名前 コレクションの Body_* / Clothes_* マテリアルのベースカラー）
#
# Blender 側の約束:
#   - コレクション名 `Variant_NN_名前` が 1 バリエーション。NN の順に並び、名前がゲーム内の色名になる
#   - マテリアル名の先頭（`_` より前）がパーツの役割: Body=体 / Clothes=服 / EyeWhite=白目 / Pupil=黒目 / Nose=鼻
#   - 色はマテリアルの「ベースカラー」で決まる（Body / Clothes はバリエーションごと、それ以外は全員共通）
#   - `Neck` エンプティが首の軸。その子にしたオブジェクトが頭として動く（呼吸・首振りのモーション）。
#     書き出されるのは Variant_01 の Neck。軸の位置を変えるときは、ツール設定の「影響の限定 > ペアレント」を有効にして
#     Neck だけを動かす（そのまま動かすと頭も一緒に動く）
import os
import re
import bpy

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GLB = os.path.join(ROOT, 'src', 'assets', 'mouse.glb')
TS = os.path.join(ROOT, 'src', 'avatarPalette.ts')


def l2s(c):
    c = min(1.0, max(0.0, c))
    v = c * 12.92 if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055
    return round(v * 255)


def base_hex(mat):
    bsdf = next(n for n in mat.node_tree.nodes if n.bl_idname == 'ShaderNodeBsdfPrincipled')
    r, g, b, _ = bsdf.inputs['Base Color'].default_value
    return (l2s(r) << 16) | (l2s(g) << 8) | l2s(b)


def role_mat(col, role):
    for obj in col.objects:
        for slot in obj.material_slots:
            if slot.material and slot.material.name.split('_')[0] == role:
                return slot.material
    raise RuntimeError(f'{col.name} に {role}_* マテリアルが見つかりません')


cols = sorted(
    (c for c in bpy.data.collections if re.match(r'^Variant_\d+_.+', c.name)),
    key=lambda c: int(c.name.split('_')[1]),
)
if not cols:
    raise RuntimeError('Variant_NN_名前 コレクションがありません')

variants = []
for c in cols:
    name = c.name.split('_', 2)[2]
    variants.append((name, base_hex(role_mat(c, 'Clothes')), base_hex(role_mat(c, 'Body'))))
if len({v[1] for v in variants}) != len(variants):
    raise RuntimeError('服の色（Clothes）が重複しています。ゲームは服の色でバリエーションを区別するので、別の色にしてください')

# 形状は先頭のバリエーションから
for o in bpy.context.view_layer.objects:
    o.select_set(False)
for o in cols[0].objects:
    if o.type in ('MESH', 'EMPTY'):
        o.select_set(True)
os.makedirs(os.path.dirname(GLB), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=GLB,
    export_format='GLB',
    use_selection=True,
    export_apply=True,
    export_yup=True,
    export_materials='EXPORT',
    export_animations=False,
    export_texcoords=False,
)

lines = [
    '// docs/mouse_export.py が docs/mouse_variants.blend から生成するファイル。手で編集しない',
    '',
    '/**',
    ' * アバター（ネズミ）のカラーバリエーション。プレイヤーの変装はここからランダムに決まり、',
    ' * NPC（一般客）も同じパレットからseedで配色するため、色ではプレイヤーとNPCを見分けられない。',
    ' * hex は服の色で、バリエーションの識別子も兼ねる（PlayerInfo.color に入る値）。body は体（毛）の色',
    ' */',
    'export const AVATAR_PALETTE: readonly { name: string; hex: number; body: number }[] = [',
]
for name, clothes, body in variants:
    lines.append(f"  {{ name: '{name}', hex: 0x{clothes:06x}, body: 0x{body:06x} }},")
lines += ['] as const;', '']
with open(TS, 'w', encoding='utf-8') as f:
    f.write('\n'.join(lines))
print('EXPORTED', GLB, TS, len(variants), 'variants')
