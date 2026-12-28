export const BOX_H: number;
export interface TeamBox { x: number; y: number; w: number; h: number; cx: number; cy: number; column: number }
export function layoutTeam(nodes: Array<{ id: string; column: number; group: string }>, width: number): {
  width: number; height: number; pos: Record<string, TeamBox>; headings: Array<{ text: string; x: number; y: number }>;
};
export function linkGeometry(a: TeamBox, b: TeamBox, kind: string): { d: string; labelX: number; labelY: number; anchor: 'end' | 'middle'; leftToRight: boolean };
export function strokeWidth(count: number, max: number): number;
