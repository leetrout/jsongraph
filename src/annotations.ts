// Simple annotation layer: group boxes (labelled frames to cluster sections)
// and sticky notes (free text). Colours are fixed so they read on both themes.
import type { Annotation } from "./types.js";

export const NOTE_COLORS: Record<string, { fill: string; text: string }> = {
  yellow: { fill: "#ffe49c", text: "#3a3320" },
  blue: { fill: "#bcd9ff", text: "#1f2f45" },
  green: { fill: "#c4f0d0", text: "#1d3a28" },
  pink: { fill: "#ffc9d8", text: "#46202e" },
};

export const GROUP_COLORS: Record<string, string> = {
  blue: "#5aa7ff",
  green: "#4ec9b0",
  amber: "#f5b14a",
  purple: "#b488ff",
};

export const NOTE_ORDER = ["yellow", "blue", "green", "pink"];
export const GROUP_ORDER = ["blue", "green", "amber", "purple"];

let seq = 0;
function newId(): string {
  seq += 1;
  return "a" + Date.now().toString(36) + "-" + seq.toString(36);
}

export function makeAnnotation(type: Annotation["type"], x: number, y: number): Annotation {
  if (type === "group") {
    return { id: newId(), type: "group", x: x - 160, y: y - 120, w: 320, h: 240, text: "Group", color: "blue" };
  }
  return { id: newId(), type: "note", x: x - 90, y: y - 60, w: 180, h: 120, text: "", color: "yellow" };
}

// tolerant normaliser for loaded/shared annotations
export function sanitizeAnnotations(arr: unknown): Annotation[] {
  if (!Array.isArray(arr)) return [];
  const out: Annotation[] = [];
  for (const a of arr as Array<Partial<Annotation>>) {
    if (!a || (a.type !== "group" && a.type !== "note")) continue;
    if (![a.x, a.y, a.w, a.h].every((n) => Number.isFinite(n))) continue;
    const colors = a.type === "group" ? GROUP_COLORS : NOTE_COLORS;
    out.push({
      id: typeof a.id === "string" ? a.id : newId(),
      type: a.type,
      x: a.x as number,
      y: a.y as number,
      w: Math.max(80, a.w as number),
      h: Math.max(50, a.h as number),
      text: typeof a.text === "string" ? a.text : "",
      color: (a.color && colors[a.color]) ? a.color : a.type === "group" ? "blue" : "yellow",
    });
  }
  return out;
}
