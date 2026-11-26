"""Sarau original acoustic/electronic kit meshes, rendered for the mobile touch surface.

Run from the app directory with:
  blender --background --threads 4 --python scripts/render-instruments-drums.py
  blender --background --threads 4 --python scripts/render-instruments-drums.py -- /tmp/sarau-drum-review review

The normal output is eight transparent WebP views. Review output adds alternate
cameras for judging shell proportions and hardware; it is not shipped.
"""
from pathlib import Path
import math
import sys

import bpy
from mathutils import Vector

APP = Path(__file__).resolve().parents[1]
ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
OUT = Path(ARGS[0]) if ARGS else APP / "assets" / "instruments" / "drums"
REVIEW = len(ARGS) > 1 and ARGS[1] == "review"
OUT.mkdir(parents=True, exist_ok=True)


def finish(obj, mat, rounded=0.0):
    obj.data.materials.append(mat)
    if rounded:
        bevel = obj.modifiers.new("Machined edge", "BEVEL")
        bevel.width = rounded
        bevel.segments = 3
        obj.modifiers.new("Weighted normals", "WEIGHTED_NORMAL")
    return obj


def material(name, color, metallic, roughness, brushed=False):
    mat = bpy.data.materials.new(name)
    mat.diffuse_color = (*color, 1)
    mat.use_nodes = True
    tree = mat.node_tree
    shader = tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*color, 1)
    shader.inputs["Metallic"].default_value = metallic
    shader.inputs["Roughness"].default_value = roughness
    if brushed:
        noise = tree.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 115
        noise.inputs["Detail"].default_value = 2
        bump = tree.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.13
        bump.inputs["Distance"].default_value = 0.035
        tree.links.new(noise.outputs["Fac"], bump.inputs["Height"])
        tree.links.new(bump.outputs["Normal"], shader.inputs["Normal"])
    return mat


def cylinder(radius, depth, xyz, mat, vertices=64, bevel=0.018):
    bpy.ops.mesh.primitive_cylinder_add(vertices=vertices, radius=radius, depth=depth, location=xyz)
    return finish(bpy.context.object, mat, bevel)


def hoop(radius, gauge, z, mat):
    bpy.ops.mesh.primitive_torus_add(major_segments=52, minor_segments=10,
        major_radius=radius, minor_radius=gauge, location=(0, 0, z))
    obj = finish(bpy.context.object, mat)
    for face in obj.data.polygons:
        face.use_smooth = True
    return obj


def block(xyz, dimensions, mat, bevel=0.04):
    bpy.ops.mesh.primitive_cube_add(size=1, location=xyz)
    obj = bpy.context.object
    obj.dimensions = dimensions
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    return finish(obj, mat, bevel)


def hardware(xyz, radius, depth, mat, vertices=12):
    return cylinder(radius, depth, xyz, mat, vertices, 0.009)


def drum(radius, depth, shell, head, snare=False):
    top = depth / 2
    cylinder(radius, depth, (0, 0, 0), shell)
    cylinder(radius * 0.92, 0.033, (0, 0, top), head, bevel=0.007)
    hoop(radius * 0.95, 0.041, top + 0.006, chrome)
    hoop(radius * 0.97, 0.033, -top + 0.024, chrome)
    count = 10 if radius > 0.92 else 8
    for index in range(count):
        angle = math.tau * index / count
        x, y = (radius + 0.02) * math.cos(angle), (radius + 0.02) * math.sin(angle)
        hardware((x, y, 0), 0.049, min(0.27, depth * 0.60), chrome)
        hardware((x, y, top - 0.006), 0.037, 0.105, hardware_dark)
        hardware((x, y, top + 0.045), 0.031, 0.035, chrome, vertices=6)
    if snare:
        block((0, -radius - 0.045, -depth * 0.12), (0.32, 0.11, 0.18), chrome)
        block((0.03, -radius - 0.115, -depth * 0.13), (0.18, 0.10, 0.067), hardware_dark)


def cymbal_profile(radius, z, mat):
    # Turn a curved bell and bowed edge into a finite-thickness radial mesh.
    profile = [(0, .135), (.13, .137), (.22, .091), (.32, .038),
               (.49, .013), (.70, .002), (.88, -.022), (1, -.058)]
    divisions = 96
    points = []
    for offset in (0, -.032):
        for position, rise in profile:
            rad = max(.002, radius * position)
            for step in range(divisions):
                a = math.tau * step / divisions
                points.append((math.cos(a)*rad, math.sin(a)*rad, z+rise+offset))
    rings = len(profile)
    faces = []
    count = rings * divisions
    for side in (0, count):
        for ring in range(rings - 1):
            for step in range(divisions):
                k = side + ring * divisions
                face = (k+step, k+(step+1)%divisions,
                        k+divisions+(step+1)%divisions, k+divisions+step)
                faces.append(face if side == 0 else face[::-1])
    edges = (rings - 1) * divisions
    for step in range(divisions):
        after = (step + 1) % divisions
        faces.append((edges+step, edges+after, count+edges+after, count+edges+step))
    mesh = bpy.data.meshes.new("Turned bronze")
    mesh.from_pydata(points, [], faces)
    mesh.update()
    obj = bpy.data.objects.new("Cymbal", mesh)
    bpy.context.collection.objects.link(obj)
    finish(obj, mat)
    for face in mesh.polygons:
        face.use_smooth = True
    for position, rise in profile[3:-1]:
        hoop(radius * position, .005, z+rise+.004, etched)


def metal(radius, spacing=None, style="hats", closed=False):
    top = .29
    cylinder(.045, .62, (0, 0, .015), chrome)
    cylinder(.10, .15, (0, 0, -.32), hardware_dark)
    if spacing is not None:
        cymbal_profile(radius * 1.015, top-spacing, lower_bronze)
    upper = cymbal_gold if style == "crash" else closed_brass if closed else hat_brass
    cymbal_profile(radius, top, upper)
    cylinder(.083, .036, (0, 0, top+.136), hardware_dark)
    block((0, 0, top+.178), (.18, .05, .063), chrome, .016)


def clap():
    block((0, 0, -.03), (1.55, 1.12, .28), hardware_dark, .14)
    block((0, 0, .11), (1.43, 1.0, .07), copper, .10)
    block((0, .02, .17), (1.18, .82, .07), plum, .09)
    block((0, .05, .221), (.80, .70, .055), violet, .08)
    for x in (-.16, 0, .16):
        block((x, .06, .25), (.042, .34, .016), plum, .013)
    for x in (-.60, .60):
        for y in (-.41, .41):
            hardware((x, y, .161), .034, .023, chrome, vertices=6)


def look_at(obj, target):
    obj.rotation_euler = (Vector(target) - obj.location).to_track_quat("-Z", "Y").to_euler()


def area(name, position, watts, color, size):
    data = bpy.data.lights.new(name, "AREA")
    data.energy = watts
    data.color = color
    data.shape = "DISK"
    data.size = size
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.location = position
    look_at(obj, (0, 0, 0))


def setup():
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.object.delete(use_global=False)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 12
    scene.cycles.use_denoising = True
    scene.world.color = (.23, .23, .23)
    scene.render.resolution_x = scene.render.resolution_y = 192
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "WEBP"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.image_settings.quality = 90
    scene.view_settings.view_transform = "AgX"
    cam = bpy.data.cameras.new("Kit lens")
    cam.type = "ORTHO"
    cam.ortho_scale = 2.39
    camera = bpy.data.objects.new("Kit lens", cam)
    bpy.context.collection.objects.link(camera)
    scene.camera = camera
    area("Warm overhead key", (-3.6, -3.3, 6), 700, (1, .84, .74), 3.5)
    area("Diffuse cool fill", (3.8, -1, 4.3), 370, (.62, .78, 1), 4.2)
    area("Hardware rim", (0, 4.5, 4), 590, (1, .90, .76), 2.4)
    return scene, camera


chrome = material("Satin nickel", (.62, .69, .76), .79, .25)
hardware_dark = material("Dark hardware", (.072, .09, .105), .48, .31)
copper = material("Copper", (.49, .225, .115), .63, .32)
plum = material("Clap module rubber", (.072, .048, .088), .06, .63)
violet = material("Clap strike membrane", (.30, .155, .40), .22, .40, True)
cymbal_gold = material("B20 crash bronze", (.68, .43, .126), .76, .29, True)
hat_brass = material("Hi-hat brushed brass", (.57, .40, .21), .71, .37, True)
closed_brass = material("Closed hi-hat matte brass", (.38, .30, .19), .72, .42, True)
lower_bronze = material("Dark lower cymbal bronze", (.33, .21, .086), .73, .33, True)
etched = material("Turned bronze etching", (.36, .23, .093), .77, .34)
warm_head = material("Coated opaque ivory", (.81, .76, .65), .02, .60, True)
cool_head = material("Coated cool ivory", (.72, .78, .80), .02, .56, True)
kick_head = material("Kick coated grey", (.07, .095, .12), .20, .57, True)
kick_shell = material("Oxblood lacquer", (.36, .096, .075), .25, .31, True)
snare_shell = material("Brushed aluminum", (.38, .45, .49), .79, .31, True)
low_shell = material("Petrol maple lacquer", (.058, .258, .277), .30, .29, True)
high_shell = material("Tobacco maple lacquer", (.48, .257, .112), .27, .32, True)

pieces = [
    ("kick", lambda: drum(.97, .62, kick_shell, kick_head)),
    ("snare", lambda: drum(.88, .44, snare_shell, warm_head, snare=True)),
    ("closed-hat", lambda: metal(.81, .095, closed=True)),
    ("open-hat", lambda: metal(.83, .29)),
    ("floor-tom", lambda: drum(.85, .79, low_shell, cool_head)),
    ("rack-tom", lambda: drum(.71, .52, high_shell, warm_head)),
    ("clap", clap),
    ("crash", lambda: metal(.98, style="crash")),
]
angles = {"": (2.4, -4.6, 7.8)}
if REVIEW:
    angles.update({"-top": (0, -.015, 9), "-side": (3.4, -7.4, 3)})
for name, model in pieces:
    scene, camera = setup()
    model()
    for angle, location in angles.items():
        camera.location = location
        look_at(camera, (0, 0, .02))
        scene.render.filepath = str(OUT / f"{name}{angle}.webp")
        bpy.ops.render.render(write_still=True)
