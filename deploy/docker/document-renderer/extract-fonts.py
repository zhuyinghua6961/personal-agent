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
        cff = font["CFF "].cff
        top = cff[cff.fontNames[0]]
        cff.fontNames[0] = name
        top.FullName = f"Noto Sans CJK SC {style}"
        top.FamilyName = "Noto Sans CJK SC"
        for subfont in top.FDArray:
            subfont.FontName = subfont.FontName.replace("NotoSansCJKjp-", "NotoSansCJKsc-")
        font.save(Path("/export-fonts") / f"{name}.otf")
