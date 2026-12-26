/**
 * A custom property keeps its color-mix() and relative colours unevaluated, so the values are read
 * off an element that actually paints them rather than off the root's own tokens.
 */
export function readColours<K extends string>(tokens: Record<K, string>): Record<K, string> {
  const colours = {} as Record<K, string>;
  const view = document.defaultView;
  if (!view) return colours;
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;top:0;left:0;visibility:hidden;pointer-events:none";
  document.body.appendChild(probe);
  const computed = view.getComputedStyle(probe);
  for (const [key, token] of Object.entries(tokens) as [K, string][]) {
    probe.style.color = `var(${token})`;
    colours[key] = computed.color;
  }
  probe.remove();
  return colours;
}

type Layer = readonly [colour: string, opacity?: number];

/** Paints colours one over the next and answers what shows, or nothing where there is no canvas to paint on. */
export function colourPainter(): ((...layers: Layer[]) => [red: number, green: number, blue: number]) | null {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  return (...layers) => {
    for (const [colour, opacity = 1] of layers) {
      context.globalAlpha = opacity;
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
    }
    const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
    return [red, green, blue];
  };
}
