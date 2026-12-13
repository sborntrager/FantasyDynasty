// Canvas chart for the player detail views. Drawing code ported from the original page.
import { useEffect, useRef } from 'react';

export const COLORS = { lime: '#b7dec4', violet: '#aabfeb', orange: '#ffc577', muted: '#b4c0b8', line: '#34423d' };

export interface Series { name: string; color: string; values: number[] }
export interface ChartData {
  x: (string | number)[];
  series: Series[];
  type: 'line' | 'bar' | 'age';
  age?: number;
}

const fmt = (x: number) => x.toFixed(1);

function draw(canvas: HTMLCanvasElement, { x, series, type, age }: ChartData) {
  const w = canvas.clientWidth, h = canvas.clientHeight, d = devicePixelRatio || 1;
  if (!w || !h) return;
  canvas.width = w * d;
  canvas.height = h * d;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(d, d);
  ctx.font = '12px system-ui';
  const left = 39, right = w - 15, top = 15, bottom = h - 29;
  const isAge = type === 'age', isBar = type === 'bar';
  const all = series.flatMap(s => s.values);
  const max = isAge ? 100 : Math.max(5, Math.ceil(Math.max(...all) / 5) * 5);
  const min = isAge ? 0 : Math.min(0, Math.floor(Math.min(...all) / 5) * 5);
  const xp = (i: number) => isBar ? left + (right - left) * (i + .5) / x.length : left + (right - left) * i / (x.length - 1);
  const yp = (v: number) => bottom - (bottom - top) * (v - min) / (max - min);

  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = min + (max - min) * i / 4, y = yp(v);
    ctx.strokeStyle = COLORS.line;
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
    ctx.fillStyle = COLORS.muted;
    ctx.fillText((Number.isInteger(v) ? String(v) : fmt(v)) + (isAge ? '%' : ''), left - 5, y);
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = COLORS.muted;
  x.forEach((v, i) => { if (!isAge || i % 3 === 0) ctx.fillText(String(v), xp(i), bottom + 9); });

  if (isBar) {
    const bar = Math.min(42, (right - left) / x.length / 3);
    series.forEach((s, j) => {
      ctx.fillStyle = s.color;
      s.values.forEach((v, i) => ctx.fillRect(xp(i) + (j - 1) * bar + 2, Math.min(yp(v), yp(0)), bar - 4, Math.abs(yp(0) - yp(v))));
    });
    return;
  }
  series.slice().reverse().forEach(s => {
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 3;
    ctx.setLineDash(s.color === COLORS.violet ? [6, 5] : []);
    ctx.beginPath();
    s.values.forEach((v, i) => i ? ctx.lineTo(xp(i), yp(v)) : ctx.moveTo(xp(i), yp(v)));
    ctx.stroke();
    ctx.setLineDash([]);
    s.values.forEach((v, i) => {
      if (!isAge || x[i] === age) {
        ctx.beginPath();
        ctx.fillStyle = isAge ? COLORS.orange : s.color;
        ctx.arc(xp(i), yp(v), 5, 0, Math.PI * 2);
        ctx.fill();
      }
    });
  });
}

export function Chart({ data, labelledBy }: { data: ChartData; labelledBy: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    draw(canvas, data);
    const observer = new ResizeObserver(() => draw(canvas, data));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [data]);
  return <canvas ref={ref} role="img" aria-labelledby={labelledBy} />;
}
