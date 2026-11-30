"""Create a synthetic renderer regression deck. Requires python-pptx and Pillow.

python test/create-ppt-fixture.py .orca/tests/ordinary.pptx
No customer document is used or modified.
"""
from io import BytesIO
from pathlib import Path
import sys
from pptx import Presentation
from pptx.util import Inches
from pptx.oxml.xmlchemy import OxmlElement
from PIL import Image

out = Path(sys.argv[1])
out.parent.mkdir(parents=True, exist_ok=True)
image = Image.new('RGB', (200, 100), 'red')
image.paste((0, 180, 60), (100, 0, 200, 100))
png = BytesIO()
image.save(png, format='PNG')
prs = Presentation()
prs.slide_width, prs.slide_height = Inches(10), Inches(5.625)
for index in range(3):
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    if index == 0:
        box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(8), Inches(1))
        box.text = 'Ordinary text slide'
        continue
    png.seek(0)
    _, rel_id = slide.part.get_or_add_image_part(png)
    bg, properties, fill = (OxmlElement(tag) for tag in ('p:bg', 'p:bgPr', 'a:blipFill'))
    blip = OxmlElement('a:blip')
    blip.set('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed', rel_id)
    fill.append(blip)
    crop = OxmlElement('a:srcRect')
    if index == 1:
        crop.set('l', '50000')  # Only the green right half should remain.
    fill.append(crop)
    stretch = OxmlElement('a:stretch')
    stretch.append(OxmlElement('a:fillRect'))
    fill.append(stretch)
    properties.append(fill)
    properties.append(OxmlElement('a:effectLst'))
    bg.append(properties)
    slide._element.cSld.insert(0, bg)
    if index == 2:
        png.seek(0)
        slide.shapes.add_picture(png, Inches(1), Inches(1), width=Inches(2))
prs.save(out)
print(out)
