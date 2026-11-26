"""Bake Sarau's original electric piano meshes into orthographic mobile artwork.

Run with Blender --background --factory-startup --python scripts/render-instruments-keys.py.
Units are relative; the playing surface uses one local unit per ivory key width.
The front of the piano is negative Y and Z is up. No external textures are used.
"""

from pathlib import Path

import bpy
from mathutils import Vector


OUTPUT = Path(__file__).resolve().parents[1] / "assets" / "instruments" / "keys"


def material(name, color, roughness, metallic=0.0):
    finish = bpy.data.materials.new(name)
    finish.use_nodes = True
    shader = finish.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*color, 1)
    shader.inputs["Metallic"].default_value = metallic
    shader.inputs["Roughness"].default_value = roughness
    return finish


def grain(finish, colors, scale, stretch, relief):
    tree = finish.node_tree
    shader = tree.nodes.get("Principled BSDF")
    coordinates = tree.nodes.new("ShaderNodeTexCoord")
    mapping = tree.nodes.new("ShaderNodeVectorMath")
    mapping.operation = "MULTIPLY"
    mapping.inputs[1].default_value = stretch
    noise = tree.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = scale
    noise.inputs["Detail"].default_value = 3.2
    ramp = tree.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.18
    ramp.color_ramp.elements[0].color = (*colors[0], 1)
    ramp.color_ramp.elements[1].position = 0.8
    ramp.color_ramp.elements[1].color = (*colors[1], 1)
    bump = tree.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = relief
    bump.inputs["Distance"].default_value = 0.018
    tree.links.new(coordinates.outputs["Generated"], mapping.inputs[0])
    tree.links.new(mapping.outputs["Vector"], noise.inputs["Vector"])
    tree.links.new(noise.outputs["Fac"], ramp.inputs[0])
    tree.links.new(noise.outputs["Fac"], bump.inputs["Height"])
    tree.links.new(ramp.outputs[0], shader.inputs["Base Color"])
    tree.links.new(bump.outputs[0], shader.inputs["Normal"])


def box(name, size, center, finish, radius):
    bpy.ops.mesh.primitive_cube_add(size=1, location=center)
    part = bpy.context.object
    part.name = name
    part.dimensions = size
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    part.data.materials.append(finish)
    bevel = part.modifiers.new("Machined edges", "BEVEL")
    bevel.width = radius
    bevel.segments = 5
    bevel.harden_normals = True
    part.modifiers.new("Face normals", "WEIGHTED_NORMAL")
    return part


def point_at(obj, target):
    obj.rotation_euler = (Vector(target) - obj.location).to_track_quat("-Z", "Y").to_euler()


def area(name, location, power, size, color):
    light = bpy.data.lights.new(name, "AREA")
    light.energy = power
    light.shape = "DISK"
    light.size = size
    light.color = color
    obj = bpy.data.objects.new(name, light)
    bpy.context.collection.objects.link(obj)
    obj.location = location
    point_at(obj, (0, 0, 0))


def studio(size, scale, camera_position):
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.object.delete(use_global=False)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 16
    scene.cycles.use_denoising = True
    scene.render.resolution_x, scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.use_border = False
    scene.render.use_crop_to_border = False
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.world.use_nodes = True
    fill = scene.world.node_tree.nodes.get("Background")
    fill.inputs["Color"].default_value = (0.51, 0.57, 0.65, 1)
    fill.inputs["Strength"].default_value = 0.43
    data = bpy.data.cameras.new("Orthographic view")
    data.type = "ORTHO"
    data.ortho_scale = scale
    cam = bpy.data.objects.new("Orthographic view", data)
    bpy.context.collection.objects.link(cam)
    cam.location = camera_position
    point_at(cam, (0, 0, 0))
    scene.camera = cam
    area("Softbox", (-5, -5, 8), 850, 6.0, (1.0, 0.9, 0.78))
    area("Window", (4, 3, 5), 550, 5.0, (0.62, 0.78, 1.0))
    return scene


def render(scene, name):
    scene.render.filepath = str(OUTPUT / f"{name}.png")
    bpy.ops.render.render(write_still=True)


def keycap(black):
    scene = studio((128, 336), 4.55, (0, -6, 14))
    # Crop framing, preserving antialiasing at the four corners of the key.
    scene.render.use_border = True
    scene.render.use_crop_to_border = True
    scene.render.border_min_x = 5 / 128
    scene.render.border_max_x = 123 / 128
    scene.render.border_min_y = 11 / 336
    scene.render.border_max_y = 321 / 336
    if black:
        cap = material("Ebony resin", (0.012, 0.013, 0.017), 0.29)
        grain(cap, ((0.010, 0.011, 0.014), (0.020, 0.023, 0.034)), 43, (1, 0.28, 1), 0.06)
        base = material("Key cap skirt", (0.004, 0.005, 0.009), 0.51)
    else:
        cap = material("Ivory resin", (0.76, 0.68, 0.55), 0.33)
        grain(cap, ((0.73, 0.61, 0.43), (0.88, 0.76, 0.57)), 48, (1, 0.5, 1), 0.025)
        base = material("Key cap skirt", (0.39, 0.29, 0.23), 0.48)
    box("Key skirt", (1.55, 4.40, 0.25), (0, 0, -0.16), base, 0.065)
    box("Playing surface", (1.52, 4.39, 0.23), (0, -0.01, 0.045), cap, 0.075)
    render(scene, "ebony" if black else "ivory")


def rear_panel():
    scene = studio((768, 88), 25.5, (0, -5, 16))
    case = material("Petrol powder coat", (0.039, 0.067, 0.086), 0.52)
    grain(case, ((0.023, 0.040, 0.050), (0.048, 0.078, 0.092)), 130, (20, 1, 1), 0.21)
    brass = material("Aged copper trim", (0.53, 0.28, 0.13), 0.39, 0.81)
    grille = material("Grille slots", (0.003, 0.008, 0.012), 0.63)
    box("Top fascia", (25.35, 2.75, 0.28), (0, 0, -0.13), case, 0.14)
    box("Lower trim", (24.60, 0.055, 0.025), (0, -1.00, 0.036), brass, 0.01)
    for direction in (-1, 1):
        for index in range(12):
            x = direction * (8.0 + index * 0.27)
            box("Cutout", (0.129, 0.47, 0.009), (x, 0.28, 0.015), grille, 0.045)
        x = direction * 11.88
        bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.12, depth=0.025, location=(x, 0.25, 0.02))
        screw = bpy.context.object
        screw.name = "Fastener head"
        screw.data.materials.append(brass)
        box("Fastener slot", (0.15, 0.022, 0.008), (x, 0.25, 0.037), grille, 0.005)
    render(scene, "fascia")


def cheek():
    scene = studio((96, 320), 5.8, (0, -4, 16))
    walnut = material("Oiled walnut", (0.17, 0.07, 0.026), 0.42)
    grain(walnut, ((0.057, 0.023, 0.010), (0.23, 0.108, 0.044)), 18, (7, 0.34, 8), 0.16)
    box("Solid wooden end cheek", (1.68, 5.75, 0.35), (0, 0, 0), walnut, 0.14)
    render(scene, "walnut-cheek")


OUTPUT.mkdir(parents=True, exist_ok=True)
keycap(False)
keycap(True)
rear_panel()
cheek()
