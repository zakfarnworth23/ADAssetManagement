import type { APIRoute } from 'astro';
import { labelSize } from '../lib/labels.ts';

/**
 * The label size as a stylesheet, because the security policy allows no styles in the page.
 * labelSize returns only numbers, so nothing else can get in here.
 */
export const GET: APIRoute = ({ url }) => {
  const { width, height } = labelSize(url.searchParams);
  // The code fills the label's short side, and the words take what is left.
  const code = Math.min(height - 2, width * 0.45);
  const small = Math.max(3.5, Math.min(9, code * 0.33, (width - code) * 0.22));
  const css = `@page custom { size: ${width}mm ${height}mm; margin: 0; }
.custom { page: custom; width: ${width}mm; height: ${(height - 0.1).toFixed(1)}mm; }
.custom .label { padding: 1mm; gap: 1mm; font-size: ${small.toFixed(1)}pt; }
.custom .label svg { width: ${code.toFixed(1)}mm; height: ${code.toFixed(1)}mm; }
.custom .label b { font-size: ${(small * 1.45).toFixed(1)}pt; }
.custom .label .item { -webkit-line-clamp: 1; }
.custom .label.code128 svg { width: 94%; height: ${(height * 0.42).toFixed(1)}mm; }
`;
  return new Response(css, { headers: { 'Content-Type': 'text/css; charset=utf-8' } });
};
