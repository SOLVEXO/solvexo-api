import { shopifyFontObject, googleFontsHref, applyThemeSettingDefaults } from './liquid-shopify-filters.util';

describe('Shopify font settings', () => {
  it('turns a font handle into the object themes read', () => {
    expect(shopifyFontObject('assistant_n4')).toMatchObject({ family: 'Assistant', weight: 400, style: 'normal', fallback_families: 'sans-serif' });
    expect(shopifyFontObject('playfair_display_i7')).toMatchObject({ family: 'Playfair Display', weight: 700, style: 'italic', fallback_families: 'serif' });
    expect(shopifyFontObject('')).toBeNull();
  });

  it('converts font_picker settings (defaults and saved values) and nothing else', () => {
    const files = [{ path: 'config/settings_schema.json', encoding: 'utf8', content: JSON.stringify([{ name: 'Type', settings: [{ type: 'font_picker', id: 'body', default: 'assistant_n4' }, { type: 'text', id: 'label', default: 'assistant_n4' }] }]) }];
    const out = applyThemeSettingDefaults(files as never, { body: 'lora_n7' });
    expect((out.body as { family: string }).family).toBe('Lora');
    expect(out.label).toBe('assistant_n4');
  });

  it('builds one Google Fonts link for the families in use, and none when there are none', () => {
    const href = googleFontsHref([{ a: shopifyFontObject('assistant_n4'), b: shopifyFontObject('playfair_display_n7'), c: 'x' }]);
    expect(href).toContain('family=Assistant:wght@400;700');
    expect(href).toContain('family=Playfair+Display:wght@400;700');
    expect(googleFontsHref([{ a: 'plain' }])).toBeNull();
  });
});

import { liquidColor, LiquidColor } from './liquid-shopify-filters.util';

describe('Shopify colour settings', () => {
  it('a colour prints as its hex and exposes red/green/blue', () => {
    const c = liquidColor('#121212') as LiquidColor;
    expect(String(c)).toBe('#121212');
    expect([c.red, c.green, c.blue]).toEqual([18, 18, 18]);
    expect(liquidColor('')).toBe('');
    expect(liquidColor('not a colour')).toBe('not a colour');
  });

  it('colour_scheme_group becomes a list of schemes, also reachable by id, with colour objects', () => {
    const files = [{ path: 'config/settings_schema.json', encoding: 'utf8', content: JSON.stringify([{ name: 'Colors', settings: [{ type: 'color_scheme_group', id: 'color_schemes', definition: [{ type: 'color', id: 'background', default: '#fff' }, { type: 'color_background', id: 'background_gradient' }] }] }]) }];
    const out = applyThemeSettingDefaults(files as never, { color_schemes: { 'scheme-1': { settings: { background: '#FFFFFF', background_gradient: '' } }, 'scheme-2': { settings: { background: '#F3F3F3' } } } });
    const list = out.color_schemes as { id: string; settings: { background: LiquidColor } }[];
    expect(list.map((s) => s.id)).toEqual(['scheme-1', 'scheme-2']);
    expect(list[0].settings.background.red).toBe(255);
    expect((list as any)['scheme-2'].settings.background.red).toBe(243);
  });
});

describe('Horizon palette settings', () => {
  const files = [{ path: 'config/settings_schema.json', encoding: 'utf8', content: JSON.stringify([{ name: 'Colors', settings: [{ type: 'color_palette', id: 'color_palette', default: { background: '#ffffff' } }, { type: 'color', id: 'palette_input_border', default: '#000000' }] }]) }];

  it('turns a color_palette into a list of colours that is also readable by name', () => {
    const out: any = applyThemeSettingDefaults(files as never, { color_palette: { background: '#ffffff', foreground: '#000000', color3: '#dfdfdf' } });
    expect(Array.isArray(out.color_palette)).toBe(true);
    expect(out.color_palette.length).toBe(3);
    expect(out.color_palette.color3.red).toBe(223);
  });

  it('resolves a setting that points at the palette ("{{ settings.color_palette.color3 }}")', () => {
    const out: any = applyThemeSettingDefaults(files as never, { color_palette: { color3: '#dfdfdf' }, palette_input_border: '{{ settings.color_palette.color3 }}' });
    expect(out.palette_input_border.green).toBe(223);
  });

  it('gives colour objects the rgb and rgba strings themes print', () => {
    const c: any = liquidColor('#ff0000');
    expect(c.rgb).toBe('255, 0, 0');
    expect(c.rgba).toBe('255, 0, 0, 1.0');
  });
});
