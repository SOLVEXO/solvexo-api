import { renderThemePreview } from './theme-package.service';

const file = (path: string, content: string) => ({ path, encoding: 'utf8' as const, content, size: 0, sha256: '' });

const render = (display?: string) =>
  renderThemePreview(
    [
      file('templates/index.liquid', '[{{ 120000 | money }}][{{ 120000 | money_with_currency }}]'),
      file('layout/theme.liquid', '{{ content_for_layout }}'),
    ],
    { shop: { name: 'S', currency: 'PKR', currency_display: display } },
  );

describe('imported theme price format', () => {
  it("follows the store's price format", async () => {
    expect((await render('symbol')).replace(/\s/g, ' ')).toContain('[Rs 1,200][Rs 1,200 PKR]');
    expect(await render('code')).toContain('[PKR 1,200][PKR 1,200]');
    expect((await render('symbol_code')).replace(/\s/g, ' ')).toContain('[Rs 1,200 PKR][Rs 1,200 PKR]');
  });
});
