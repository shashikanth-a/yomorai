import { describe, expect, it } from 'vitest';
import { componentWords, ownNameWords, statedClasses, type PropertyClass } from './intent-items.ts';

const states = (text: string) => [...statedClasses(text)].sort();
const has = (text: string, cls: PropertyClass) => statedClasses(text).has(cls);

describe('CLASS-023 vocabulary', () => {
  it('[CLASS-023] loose real-world phrasings state each class', () => {
    const cases: [PropertyClass, string[]][] = [
      [
        'colour',
        [
          'Make the CTA darker',
          'Brighter hero',
          'New brand teal for links',
          'Switch the palette',
          'Dark mode for the header',
          'Recoloured badges',
          'Navy footer',
          'Use #0f766e for links',
          'Higher contrast on muted text',
          'Lighten the muted text',
          'Theme update',
        ],
      ],
      ['typography', ['Bolder headings', 'Use the new typeface', 'Uppercase labels on tabs', 'Bump the text size of prices', 'Tweak line height in cards', 'Heavier font weight']],
      [
        'spacing',
        ['Tighter cards', 'Roomier footer', 'More breathing room around the form', 'Compact table rows', 'Padded inputs', 'Reduce the gap between tiles', 'Spacing pass on checkout', 'Airy layout'],
      ],
      ['shape', ['Pill buttons', 'Rounder corners on cards', 'Square avatars', 'Thinner borders', 'Radius tweak']],
      [
        'accessibility',
        ['Add aria-label to the close button', 'Fix focus ring', 'Screen reader text for icons', 'Alt text for product images', 'Keyboard navigation in the menu', 'a11y fixes', 'Accessibility pass'],
      ],
    ];
    for (const [cls, texts] of cases) for (const t of texts) expect(has(t, cls), `${cls}: ${t}`).toBe(true);
  });

  it('[CLASS-023] size words state spacing and typography; restyle words state colour, typography, spacing and shape', () => {
    expect(states('Bigger buttons')).toEqual(['spacing', 'typography']);
    expect(states('Narrower sidebar')).toEqual(['spacing', 'typography']);
    for (const t of ['Restyle the pricing cards', 'Checkout redesign', 'Refresh the header', 'Visual update for the footer', 'Polish the nav', 'Design update', 'Revamped hero'])
      expect(states(t), t).toEqual(['colour', 'shape', 'spacing', 'typography']);
  });

  it('[CLASS-023] a negation denies only the words it reaches in its own clause', () => {
    expect(has('No functional changes; colours updated', 'colour')).toBe(true);
    expect(has('Not a redesign, just new colours', 'colour')).toBe(true);
    expect(states('Not a redesign, just new colours')).toEqual(['colour']);
    expect(has('Brand colours, no logic changes', 'colour')).toBe(true);
    expect(states('No colour changes')).toEqual([]);
    expect(states('Without spacing changes')).toEqual([]);
    expect(states('Colours unchanged')).toEqual([]);
    expect(states("Doesn't touch the colours")).toEqual([]);
    expect(states('Footer padding grows (colours unchanged)')).toEqual(['spacing']);
    expect(states('Swaps the plain cross on the filters dialog for the circled close icon from the new icon set.')).toEqual([]);
    expect(states('`src/styles/tokens.css`: token touch-up.')).toEqual([]);
  });

  it('[CLASS-023] element names: aliases, BEM blocks, CSS-modules names; utilities and hashes give nothing', () => {
    expect(componentWords('NavBtn')).toEqual(['nav', 'button']);
    expect(componentWords('Modal')).toEqual(['dialog']);
    expect(componentWords('SiteNavigation')).toEqual(['site', 'nav']);
    expect(componentWords('HeroImage')).toEqual(['hero', 'img']);
    expect(ownNameWords('brand__sub')).toEqual(['brand']);
    expect(ownNameWords('ProductCard_root__x8f2a')).toEqual(['product', 'card', 'root']);
    expect(ownNameWords('button--primary')).toEqual(['button', 'primary']);
    expect(ownNameWords('css-1x2y3z')).toEqual(['css']);
    for (const u of ['px-4', 'md:flex', 'text-[13px]', 'hidden', 'rounded-lg', 'bg-teal-600', 'flex']) expect(ownNameWords(u), u).toEqual([]);
  });
});
