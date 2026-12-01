/**
 * Download an on-screen SVG chart as SVG or PNG.
 *
 * Charts are styled with CSS variables (light/dark themes), which an
 * exported file would lose. Each element's computed paint and text styles
 * are copied onto the clone as inline attributes, and the current page
 * background is painted behind it, so the file looks like the screen.
 */

const STYLE_PROPS = [
  "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "stroke-dasharray", "stroke-linecap",
  "opacity", "font-family", "font-size", "font-weight", "text-anchor", "dominant-baseline", "letter-spacing",
] as const;

function inlineStyles(source: Element, target: Element) {
  const computed = window.getComputedStyle(source);
  const style = STYLE_PROPS.map((prop) => `${prop}:${computed.getPropertyValue(prop)}`).join(";");
  target.setAttribute("style", `${style};${target.getAttribute("style") ?? ""}`);
  const sourceKids = source.children;
  const targetKids = target.children;
  for (let i = 0; i < sourceKids.length && i < targetKids.length; i += 1) inlineStyles(sourceKids[i], targetKids[i]);
}

function background(element: Element) {
  let node: Element | null = element;
  while (node) {
    const color = window.getComputedStyle(node).backgroundColor;
    if (color && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) return color;
    node = node.parentElement;
  }
  return "#ffffff";
}

function serialise(svg: SVGSVGElement) {
  const rect = svg.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const clone = svg.cloneNode(true) as SVGSVGElement;
  inlineStyles(svg, clone);
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  if (!clone.getAttribute("viewBox")) clone.setAttribute("viewBox", `0 0 ${width} ${height}`);
  const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  bg.setAttribute("x", "-10000");
  bg.setAttribute("y", "-10000");
  bg.setAttribute("width", "20000");
  bg.setAttribute("height", "20000");
  bg.setAttribute("fill", background(svg));
  clone.insertBefore(bg, clone.firstChild);
  return { text: new XMLSerializer().serializeToString(clone), width, height };
}

function save(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function slug(text: string) {
  return text.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "chart";
}

/** The largest SVG inside ``root`` (the chart, not an icon). */
export function findChartSvg(root: Element | null): SVGSVGElement | null {
  if (!root) return null;
  let best: SVGSVGElement | null = null;
  let area = 0;
  root.querySelectorAll("svg").forEach((svg) => {
    const rect = svg.getBoundingClientRect();
    if (rect.width * rect.height > area) {
      area = rect.width * rect.height;
      best = svg;
    }
  });
  return area > 2500 ? best : null;
}

export function downloadSvg(svg: SVGSVGElement, title: string) {
  save(new Blob([serialise(svg).text], { type: "image/svg+xml;charset=utf-8" }), `${slug(title)}.svg`);
}

export async function downloadPng(svg: SVGSVGElement, title: string, scale = 2) {
  const { text, width, height } = serialise(svg);
  const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("The chart could not be drawn as an image."));
      image.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is not available in this browser.");
    context.scale(scale, scale);
    context.drawImage(image, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("The PNG could not be created.");
    save(blob, `${slug(title)}.png`);
  } finally {
    URL.revokeObjectURL(url);
  }
}
