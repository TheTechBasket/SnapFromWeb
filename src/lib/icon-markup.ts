/**
 * Renders a Hugeicons icon as an inline `<svg>` string.
 *
 * React components should use `HugeiconsIcon` from `@hugeicons/react` instead;
 * this exists for the code that builds HTML strings, such as the result cards in
 * `src/pages/index.astro`. Icon data comes from `@hugeicons/core-free-icons`,
 * the same set published at https://allsvgicons.com/pack/hugeicons/.
 */
import type { IconSvgElement } from '@hugeicons/react';

interface IconMarkupOptions {
  size?: number | string;
  className?: string;
  strokeWidth?: number;
}

/** Hugeicons stores attributes in camelCase; SVG wants them hyphenated. */
const ATTRIBUTE_NAMES: Record<string, string> = {
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  strokeWidth: 'stroke-width',
};

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function elementAttributes(attributes: Record<string, string | number>): string {
  return Object.entries(attributes)
    .filter(([name]) => name !== 'key')
    .map(([name, value]) => `${ATTRIBUTE_NAMES[name] ?? name}="${escapeAttribute(String(value))}"`)
    .join(' ');
}

export function iconMarkup(icon: IconSvgElement, options: IconMarkupOptions = {}): string {
  const { size = 24, className, strokeWidth } = options;

  const root = [
    'xmlns="http://www.w3.org/2000/svg"',
    `width="${size}"`,
    `height="${size}"`,
    'viewBox="0 0 24 24"',
    'fill="none"',
    'color="currentColor"',
    ...(className ? [`class="${escapeAttribute(className)}"`] : []),
    ...(strokeWidth === undefined
      ? []
      : [`stroke-width="${strokeWidth}"`, 'stroke="currentColor"']),
  ];

  const children = icon.map(([tag, attributes]) => `<${tag} ${elementAttributes(attributes)} />`);

  return `<svg ${root.join(' ')}>${children.join('')}</svg>`;
}
