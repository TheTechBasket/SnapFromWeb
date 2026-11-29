import { describe, expect, it } from 'vitest';

import { iconMarkup } from '@/lib/icon-markup';
import type { IconSvgElement } from '@hugeicons/react';

const icon: IconSvgElement = [
  [
    'path',
    { d: 'M1 2', stroke: 'currentColor', strokeLinecap: 'round', strokeWidth: '1.5', key: '0' },
  ],
  ['circle', { cx: '12', cy: '12', r: '3', key: '1' }],
];

describe('iconMarkup', () => {
  it('renders a self-contained svg element', () => {
    const markup = iconMarkup(icon);

    expect(markup).toMatch(/^<svg /);
    expect(markup).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(markup).toContain('viewBox="0 0 24 24"');
    expect(markup).toContain('fill="none"');
    expect(markup).toContain('color="currentColor"');
    expect(markup).toContain('width="24"');
    expect(markup).toContain('height="24"');
    expect(markup.endsWith('</svg>')).toBe(true);
  });

  it('applies size and className when provided', () => {
    const markup = iconMarkup(icon, { size: 20, className: 'w-5 h-5' });

    expect(markup).toContain('width="20"');
    expect(markup).toContain('height="20"');
    expect(markup).toContain('class="w-5 h-5"');
  });

  it('hyphenates camelCase icon attributes and drops the React key', () => {
    const markup = iconMarkup(icon);

    expect(markup).toContain('stroke-linecap="round"');
    expect(markup).toContain('stroke-width="1.5"');
    expect(markup).not.toContain('key=');
    expect(markup).toContain('<circle cx="12" cy="12" r="3" />');
  });

  it('only emits stroke overrides for the root when asked', () => {
    expect(iconMarkup(icon)).not.toContain('stroke="currentColor" stroke-width="2"');
    expect(iconMarkup(icon, { strokeWidth: 2 })).toContain(
      'stroke-width="2" stroke="currentColor">',
    );
  });

  it('escapes attribute values', () => {
    const markup = iconMarkup([['path', { d: 'a"b<c>&d' }]], { className: 'a"b' });

    expect(markup).toContain('d="a&quot;b&lt;c&gt;&amp;d"');
    expect(markup).toContain('class="a&quot;b"');
  });
});
