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
