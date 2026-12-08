# supermarket_stage.blend から「モジュール集」store_modules.blend を作る（最初の 1 回だけ使う）。
#
#   /Applications/Blender.app/Contents/MacOS/Blender -b docs/supermarket_stage.blend --python docs/store_modules_build.py
#
# 出力: docs/store_modules.blend
#   すでにある場合は上書きしない（モジュールを手で直した後に消してしまわないように）。作り直すときは末尾に `-- --force` を付ける。
#
# supermarket_stage.blend は「スタンダード」ステージを丸ごと 1 つのシーンとして作ってあり、棚は長さごとに 1 メッシュになっている。
# ステージエディタ製の好きな大きさの棚に当てはめられるよう、ここで繰り返しの単位（棚 1 スパン・エンド看板・商品 1 ブロックなど）に
# 切り出し、1 モジュール = 1 オブジェクトとして並べ直す。以後はこの store_modules.blend を直接編集して差し替える
# （ゲームへの書き出しは docs/store_modules_export.py、モジュールの約束ごともそちらのコメントを参照）。
import os
import re
import sys
import collections
import bpy
import bmesh
from mathutils import Matrix, Vector

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'docs', 'store_modules.blend')
FORCE = '--force' in sys.argv

if os.path.exists(OUT) and not FORCE:
    raise SystemExit(f'{OUT} は既にあります。作り直す（手で直した内容は消えます）なら `-- --force` を付けてください')

D = bpy.data


def material(name, color=None):
    m = D.materials.get(name)
    if m is None:
        m = D.materials.new(name)
        m.use_nodes = True
        bsdf = next(n for n in m.node_tree.nodes if n.bl_idname == 'ShaderNodeBsdfPrincipled')
        bsdf.inputs['Base Color'].default_value = (*color, 1.0)
        bsdf.inputs['Roughness'].default_value = 0.8
    return m


# 料金帯の色が入る面（ゲーム側で金・銀・銅・水色に塗る）。Blender 上では白
M_TIER = material('M_tier', (1.0, 1.0, 1.0))


class Part:
    """つながった面のかたまり（ルーズパーツ）"""

    def __init__(self, verts, mat):
        self.verts = verts
        self.mat = mat
        xs = [v.co.x for v in verts]
        ys = [v.co.y for v in verts]
        zs = [v.co.z for v in verts]
        self.min = Vector((min(xs), min(ys), min(zs)))
        self.max = Vector((max(xs), max(ys), max(zs)))
        self.size = self.max - self.min

    def size_is(self, x, y, z, tol=0.02):
        return abs(self.size.x - x) < tol and abs(self.size.y - y) < tol and abs(self.size.z - z) < tol


class Builder:
    """元のメッシュから必要な部分を集めて 1 モジュール分のメッシュを組み立てる"""

    def __init__(self):
        self.bm = bmesh.new()
        self.bm.loops.layers.uv.new('UVMap')
        self.mats = []

    def mat_index(self, m):
        if m not in self.mats:
            self.mats.append(m)
        return self.mats.index(m)

    def add(self, obj_name, keep=None, matrix=None, remap=None):
        """obj_name のメッシュ（ローカル座標）を足す。keep(part) が False のルーズパーツは捨てる。remap はマテリアル名の置き換え"""
        obj = D.objects[obj_name]
        # 追加した分 = 追加前に無かった要素（削除の後は並び順が「追加順」にならないので、順番では切り出せない）
        old_verts = set(self.bm.verts)
        old_faces = set(self.bm.faces)
        self.bm.from_mesh(obj.data)
        new_verts = [v for v in self.bm.verts if v not in old_verts]
        new_faces = [f for f in self.bm.faces if f not in old_faces]
        slot_mats = [s.material for s in obj.material_slots]
        face_mat = {}
        for f in new_faces:
            m = slot_mats[f.material_index]
            face_mat[f] = m  # keep には置き換え前のマテリアル名を渡す
            if remap and m.name in remap:
                m = remap[m.name]
            f.material_index = self.mat_index(m)
        # ルーズパーツに分ける
        seen = set()
        doomed = []
        for v in new_verts:
            if v in seen:
                continue
            stack = [v]
            seen.add(v)
            group = []
            while stack:
                c = stack.pop()
                group.append(c)
                for e in c.link_edges:
                    w = e.other_vert(c)
                    if w not in seen:
                        seen.add(w)
                        stack.append(w)
            faces = {f for gv in group for f in gv.link_faces}
            if not faces:
                doomed.extend(group)  # 面のない頂点（元データの目印）は要らない
                continue
            counts = collections.Counter(face_mat[f].name for f in faces)
            part = Part(group, counts.most_common(1)[0][0])
            if keep and not keep(part):
                doomed.extend(group)
        if doomed:
            bmesh.ops.delete(self.bm, geom=doomed, context='VERTS')
        if matrix is not None:
            bmesh.ops.transform(self.bm, matrix=matrix, verts=[v for v in self.bm.verts if v not in old_verts])
        return self

    def box(self, lo, hi, mat):
        """直方体を足す"""
        lo = Vector(lo)
        hi = Vector(hi)
        res = bmesh.ops.create_cube(self.bm, size=1.0)
        verts = res['verts']
        size = hi - lo
        m = Matrix.Translation((lo + hi) / 2) @ Matrix.Diagonal((size.x, size.y, size.z, 1.0))
        bmesh.ops.transform(self.bm, matrix=m, verts=verts)
        idx = self.mat_index(mat)
        for f in {f for v in verts for f in v.link_faces}:
            f.material_index = idx
        return self

    def cut_x(self, x_min, x_max):
        """x_min〜x_max の外側を切り落とす"""
        for x, inner in ((x_min, True), (x_max, False)):
            geom = list(self.bm.verts) + list(self.bm.edges) + list(self.bm.faces)
            bmesh.ops.bisect_plane(
                self.bm, geom=geom, dist=1e-5, plane_co=(x, 0, 0), plane_no=(1, 0, 0),
                clear_inner=inner, clear_outer=not inner,
            )
        return self

    def transform(self, matrix):
        bmesh.ops.transform(self.bm, matrix=matrix, verts=list(self.bm.verts))
        return self

    def bounds(self):
        xs = [v.co.x for v in self.bm.verts]
        ys = [v.co.y for v in self.bm.verts]
        zs = [v.co.z for v in self.bm.verts]
        return Vector((min(xs), min(ys), min(zs))), Vector((max(xs), max(ys), max(zs)))


modules = collections.OrderedDict()  # id -> (Builder, anchors, group)


def register(mod_id, builder, group, anchors=()):
    """anchors: (名前, 中心, 大きさ, Z回転)。モジュールの子エンプティ `<id>__<名前>` になる"""
    if len(builder.bm.verts) == 0:
        raise RuntimeError(f'{mod_id}: 形状が空です（元の blend の構成が変わった？）')
    modules[mod_id] = (builder, list(anchors), group)


T = Matrix.Translation


def flat_text(p):
    """看板の文字（厚みのない赤・青のパーツ）。文字はゲーム側で描くので取り除く"""
    return p.mat in ('M_red', 'M_blue') and p.size.y < 0.005


# ---------------------------------------------------------------------------
# 什器
# ---------------------------------------------------------------------------

def bay(frame_name, length, x_tops, depth_base, depth_board, top):
    """棚フレームの 1 スパン（支柱 1 本＋棚板＋プライスレール＋背面の網＋台座）を切り出す。原点は背面・床・幅の中央"""
    # 支柱の本数から 1 スパンの幅を出す
    probe = Builder().add(frame_name)
    n_posts = 0
    seen = set()
    for v in probe.bm.verts:
        if v in seen:
            continue
        stack = [v]
        seen.add(v)
        group = []
        while stack:
            c = stack.pop()
            group.append(c)
            for e in c.link_edges:
                w = e.other_vert(c)
                if w not in seen:
                    seen.add(w)
                    stack.append(w)
        p = Part(group, '')
        if abs(p.size.x - 0.04) < 0.005 and abs(p.size.y - 0.04) < 0.01 and p.size.z > 1.0:
            n_posts += 1
    pitch = (length - 0.04) / (n_posts - 1)
    x0 = -length / 2
    b = Builder().add(frame_name).cut_x(x0 - 1.0, x0 + pitch - 0.0005)
    b.transform(T((-(x0 + pitch / 2), 0, 0)))
    anchors = []
    for k, z in enumerate(x_tops):
        depth = depth_base if k == 0 else depth_board
        z_next = x_tops[k + 1] - 0.08 if k + 1 < len(x_tops) else top
        h = z_next - z
        w = pitch - 0.07
        anchors.append((f'row{k}', (0.012, -depth / 2 - 0.01, z + h / 2), (w, depth - 0.03, h), 0))
    print(f'{frame_name}: posts={n_posts} pitch={pitch:.4f}')
    return b, anchors


b, a = bay('Shelf_14_Snack_A_frame', 8.92, [0.3, 0.68, 1.06, 1.44, 1.82], 0.76, 0.54, 2.2)
register('gondola_bay', b, 'fixture', a)

b, a = bay('Shelf_02_Meat_A_frame', 15.92, [0.3, 0.645, 0.99, 1.335, 1.68], 0.68, 0.50, 2.0)
register('wallcase_bay', b, 'fixture', a)

# エンドパネル（棚の端の側板）
register(
    'gondola_end',
    Builder().add('Shelf_14_Snack_body', keep=lambda p: p.size_is(0.04, 1.56, 2.2) and p.min.x < 0).transform(T((4.48, 0, 0))),
    'fixture',
)
register(
    'wallcase_end',
    Builder().add('Shelf_02_Meat_body', keep=lambda p: p.size_is(0.04, 0.7, 2.0) and p.min.x < 0).transform(T((7.98, -0.1, 0))),
    'fixture',
)

# 棚の天板（料金帯の色）。1×1 の板で、ゲーム側が棚の大きさに引き伸ばす
register('shelf_cap', Builder().box((-0.5, -0.5, 0), (0.5, 0.5, 0.06), M_TIER), 'fixture')

# 平台: 台（箱＋天板＋プライスレール）／中央の段／ポール看板
register(
    'island_base',
    Builder().add('Shelf_23_Snack_Island_body', keep=lambda p: p.max.z < 0.76),
    'fixture',
    [('top', (0, 0, 0.741 + 0.15), (2.18, 2.18, 0.3), 0)],
)
register(
    'island_riser',
    Builder().add('Shelf_23_Snack_Island_body', keep=lambda p: p.mat == 'M_blue_light', remap={'M_blue_light': M_TIER}),
    'fixture',
    [('top', (0, 0, 0.981 + 0.15), (1.2, 1.2, 0.3), 0)],
)

# ---------------------------------------------------------------------------
# 看板（文字はゲーム側で描く。label アンカーが文字を載せる面）
# ---------------------------------------------------------------------------

# ゴンドラのエンド看板: 地のパネル（料金帯の色）＋星形＋白いボード
register(
    'end_sign',
    Builder().add('Shelf_14_Snack_endN', keep=lambda p: not flat_text(p), remap={'M_pink': M_TIER}),
    'sign',
    [('label', (0, -0.036, 1.58), (1.0, 1, 0.5), 0)],
)

# 平台のポール看板（両面）
b = Builder().add('Shelf_23_Snack_Island_body', keep=lambda p: p.size.x < 0.06 and p.size.z > 0.7)
b.add('Shelf_23_Snack_Island_signN', keep=lambda p: not flat_text(p))
b.add('Shelf_23_Snack_Island_signS', keep=lambda p: not flat_text(p), matrix=Matrix.Rotation(3.14159265, 4, 'Z'))
register(
    'island_sign',
    b,
    'sign',
    [('label', (0, -0.036, 2.0), (1.36, 1, 0.5), 0), ('label_b', (0, 0.036, 2.0), (1.36, 1, 0.5), 3.14159265)],
)

# 壁面ケースの上の売り場ボード。原点はボードの中心・背面
b = Builder().add('Shelf_02_Meat_signs', keep=lambda p: p.size_is(1.89, 0.03, 1.05) and p.min.x < -4)
lo, hi = b.bounds()
b.transform(T((-(lo.x + hi.x) / 2, -hi.y, -(lo.z + hi.z) / 2)))
register('wall_board', b, 'sign', [('label', (0, -0.036, 0), (1.7, 1, 0.9), 0)])

# 壁面ケースの上の白い帯（長さ 1。ゲーム側が棚の長さに引き伸ばし、スローガンの文字を載せる）
register(
    'wall_band',
    Builder().box((-0.5, -0.02, -0.21), (0.5, 0, 0.21), D.materials['M_white']),
    'sign',
    [('label', (0, -0.024, 0), (1.0, 1, 0.42), 0)],
)

# 出口の看板（EXIT の文字つき）。原点は下端・中央
register('exit_sign', Builder().add('ExitSign').transform(T((0, 0, -2.67))), 'sign')

# ---------------------------------------------------------------------------
# 小物
# ---------------------------------------------------------------------------

register('register', Builder().add('Register_L'), 'prop')
register('basket_stack', Builder().add('BasketStack_L'), 'prop')
# 出口のゲート: 柱と、長さ 1 に正規化した梁（ゲーム側が出口の幅に引き伸ばす）
register(
    'exit_post',
    Builder().add('ExitGate', keep=lambda p: p.size.z > 2 and p.min.x < 0).transform(T((1.5, 13.85, 0))),
    'prop',
)
register(
    'exit_lintel',
    Builder().add('ExitGate', keep=lambda p: p.size.x > 3).transform(Matrix.Diagonal((1 / 3.25, 1, 1, 1)) @ T((0, 13.85, -2.45))),
    'prop',
)

# ---------------------------------------------------------------------------
# 商品（種類ごとに、いちばん小さいブロックを 1 つ）
# ---------------------------------------------------------------------------

CAT_OF = {
    'Fish': 'fish', 'Dried': 'dried', 'Meat': 'meat', 'Deli': 'deli', 'Bakery': 'bakery', 'Liquor': 'liquor',
    'Drink': 'drink', 'Dairy': 'dairy', 'Frozen': 'frozen', 'Produce': 'produce', 'Snack': 'snack', 'Grocery': 'grocery',
}
kinds = collections.OrderedDict()
for o in D.collections['Products'].objects:
    m = re.match(r'Block_(.+)_(\d+)x(\d+)x(\d+)$', o.data.name)
    s = re.match(r'Shelf_\d+_([A-Za-z]+)', o.name)
    if not m or not s:
        continue
    kind = m.group(1)
    n = tuple(int(m.group(i)) for i in (2, 3, 4))
    e = kinds.setdefault(kind, {'best': None, 'cats': collections.Counter()})
    e['cats'][CAT_OF[s.group(1)]] += 1
    key = (n[0] * n[1] * n[2], n[0])
    if e['best'] is None or key < e['best'][0]:
        e['best'] = (key, o.name, n)
for kind, e in kinds.items():
    cat = e['cats'].most_common(1)[0][0]
    _, src, n = e['best']
    keep = None
    if n[1] > 1:
        # 奥に 2 列あるブロックは手前の 1 列だけにする（奥の列は棚に並べるとほとんど見えず、描画の負荷だけ増える）
        depth = D.objects[src].dimensions.y
        keep = lambda p, limit=depth / n[1]: (p.min.y + p.max.y) / 2 < limit
    register(f'prod_{cat}_{kind}', Builder().add(src, keep=keep), f'prod_{cat}')

# ---------------------------------------------------------------------------
# オブジェクト化して並べる
# ---------------------------------------------------------------------------

scene = bpy.context.scene
old_objects = list(D.objects)
old_cols = list(scene.collection.children)

col = D.collections.new('Modules')
scene.collection.children.link(col)

ROWS = collections.OrderedDict()
for mod_id, (builder, anchors, group) in modules.items():
    ROWS.setdefault(group, []).append(mod_id)

y = 0.0
for group, ids in ROWS.items():
    spacing = 0.9 if group.startswith('prod_') else 3.0
    for i, mod_id in enumerate(ids):
        builder, anchors, _ = modules[mod_id]
        mesh = D.meshes.new(f'{mod_id}_mesh')
        builder.bm.normal_update()
        builder.bm.to_mesh(mesh)
        builder.bm.free()
        for m in builder.mats:
            mesh.materials.append(m)
        obj = D.objects.new(mod_id, mesh)
        obj.location = (i * spacing, y, 0)
        col.objects.link(obj)
        for name, center, size, rot_z in anchors:
            e = D.objects.new(f'{mod_id}__{name}', None)
            e.empty_display_type = 'CUBE'
            e.empty_display_size = 0.5
            e.parent = obj
            e.location = center
            e.scale = size
            e.rotation_euler = (0, 0, rot_z)
            col.objects.link(e)
    y -= 1.2 if group.startswith('prod_') else 4.0

# 元のシーン（ステージ丸ごと）は消して、モジュールだけのファイルにする
for o in old_objects:
    D.objects.remove(o, do_unlink=True)
for c in old_cols:
    D.collections.remove(c)
for _ in range(3):
    bpy.ops.outliner.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)

bpy.ops.wm.save_as_mainfile(filepath=OUT, check_existing=False)
print('BUILT', OUT, len(modules), 'modules')
