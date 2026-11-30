/** OOXML source cropping followed by stretching into the destination fill rectangle. */
export function pictureGeometry(crop = {}, fill = {}, width, height) {
  const { l = 0, r = 0, t = 0, b = 0 } = crop;
  const { l: fl = 0, r: fr = 0, t: ft = 0, b: fb = 0 } = fill;
  if (![l, r, t, b, fl, fr, ft, fb, width, height].every(Number.isFinite) ||
      1 - l - r <= 0 || 1 - t - b <= 0 || 1 - fl - fr <= 0 || 1 - ft - fb <= 0) {
    throw new Error('圖片背景的裁切或縮放範圍無效。');
  }
  return {
    left: width * fl, top: height * ft,
    width: width * (1 - fl - fr), height: height * (1 - ft - fb),
    imageWidth: 100 / (1 - l - r), imageHeight: 100 / (1 - t - b),
    imageLeft: -l * 100 / (1 - l - r), imageTop: -t * 100 / (1 - t - b)
  };
}

export function configurePresentation(previewer, prepared) {
  const pptx = previewer.pptx;
  const byPath = new Map(pptx.slides.map(slide => [slide.name, slide]));
  pptx.slides = prepared.slidePaths.map(path => {
    const slide = byPath.get(path);
    if (!slide) throw new Error(`簡報投影片解析失敗：${path}`);
    return slide;
  });
  const renderer = previewer.htmlRender;
  const original = renderer._renderBackground;
  renderer._renderBackground = function (slide, container) {
    const owner = [slide, slide.slideLayout, slide.slideMaster].find(part => part?.background && part.background.type !== 'none');
    const bg = owner?.background;
    if (bg?.type !== 'blipFill') return original.call(this, slide, container);
    if (!bg.base64?.startsWith('data:image/')) throw new Error(`無法載入圖片背景：${owner.name}`);
    const geometry = pictureGeometry(prepared.backgrounds.get(owner.name)?.crop, bg.fillRect, this.renderPort.width, this.renderPort.height);
    const layer = document.createElement('div');
    layer.className = 'slide-background';
    Object.assign(layer.style, {
      position: 'absolute', overflow: 'hidden',
      left: `${geometry.left}px`, top: `${geometry.top}px`, width: `${geometry.width}px`, height: `${geometry.height}px`,
      opacity: String(bg.alpha ?? 1)
    });
    const image = document.createElement('img');
    image.alt = '';
    image.draggable = false;
    image.src = bg.base64;
    Object.assign(image.style, {
      position: 'absolute', maxWidth: 'none',
      width: `${geometry.imageWidth}%`, height: `${geometry.imageHeight}%`,
      left: `${geometry.imageLeft}%`, top: `${geometry.imageTop}%`
    });
    layer.append(image);
    container.append(layer);
  };
}
