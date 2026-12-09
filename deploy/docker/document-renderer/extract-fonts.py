from pathlib import Path

from fontTools.ttLib import TTFont


source = Path("/usr/share/fonts/opentype/noto")
for style in ("Regular", "Bold"):
    with TTFont(source / f"NotoSansCJK-{style}.ttc", fontNumber=2) as font:
        name = font["name"].getDebugName(6)
        if name != f"NotoSansCJKsc-{style}":
            raise ValueError(f"unexpected simplified Chinese face: {name}")
        # The shared CFF table uses the collection's first (Japanese) name.
        # Match the extracted face's PostScript name when Writer embeds it.
        font["CFF "].cff.fontNames[0] = name
        font.save(Path("/export-fonts") / f"{name}.otf")
