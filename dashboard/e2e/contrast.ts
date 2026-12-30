import type { Locator } from "@playwright/test";

/** WCAG contrast of an element's text against the first opaque background above
 *  it, with the opacity of the element and its ancestors blended into the text
 *  colour (secondary text is the foreground colour at reduced opacity). */
export function effectiveContrast(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    const rgb = (css: string): number[] => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      ctx.canvas.width = 1;
      ctx.canvas.height = 1;
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    // Opacity counts up to the element that paints the background; above it, an
    // ancestor dims text and background alike and the ratio does not change.
    let opacity = 1;
    let background: number[] | null = null;
    for (let node: Element | null = el; node !== null && background === null; node = node.parentElement) {
      const style = getComputedStyle(node);
      opacity *= parseFloat(style.opacity);
      const own = rgb(style.backgroundColor);
      if (own[3] === 255) background = own;
    }
    const bg = background ?? rgb(getComputedStyle(document.body).backgroundColor);
    const fg = rgb(getComputedStyle(el).color);
    const mixed = [0, 1, 2].map((i) => fg[i]! * opacity + bg[i]! * (1 - opacity));
    const luminance = (c: number[]) => {
      const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(c[0]!) + 0.7152 * channel(c[1]!) + 0.0722 * channel(c[2]!);
    };
    const [a, b] = [luminance(mixed), luminance(bg)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}
