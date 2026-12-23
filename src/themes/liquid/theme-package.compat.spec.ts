import { buildStoredZip, dedupeInlineAssets, readThemeZip, renderThemePreview, validateThemePackage } from './theme-package.service';

const f = (path: string, content: string) => ({ path, encoding: 'utf8' as const, content, size: content.length, sha256: '' });
const LAYOUT = '<html><body>{{ content_for_layout }}</body></html>';

describe('real-world Shopify theme compatibility', () => {
  it('imports a GitHub-style ZIP: wrapper folder, README/.github ignored, commented JSON template, section without schema', async () => {
    const files: Array<[string, string]> = [
      ['my-theme-main/README.md', '# theme'],
      ['my-theme-main/.github/workflows/ci.yml', 'name: ci'],
      ['my-theme-main/layout/theme.liquid', LAYOUT],
      ['my-theme-main/templates/index.json', '/* auto-generated */\n{"sections":{"a":{"type":"plain"}},"order":["a"],}'],
      ['my-theme-main/sections/plain.liquid', '<p>no schema here</p>'],
    ];
    const zip = buildStoredZip(files.map(([path, c]) => ({ path, data: Buffer.from(c) })));
    const parsed = await readThemeZip(zip);
    expect(parsed.map((x) => x.path).sort()).toEqual(['layout/theme.liquid', 'sections/plain.liquid', 'templates/index.json']);
    expect(() => validateThemePackage(parsed)).not.toThrow();
    expect(await renderThemePreview(parsed)).toContain('no schema here');
  });

  it('accepts a classic theme whose home page is templates/index.liquid and renders per-page liquid templates', async () => {
    const files = [
      f('layout/theme.liquid', LAYOUT),
      f('templates/index.liquid', '<h1>HOME</h1>'),
      f('templates/product.liquid', '<h1>PRODUCT {{ product.title }}</h1>'),
    ];
    expect(() => validateThemePackage(files)).not.toThrow();
    const html = await renderThemePreview(files, { product: { id: 1, title: 'Mug' }, request: { page_type: 'product' } }, '/products/mug');
    expect(html).toContain('PRODUCT Mug');
  });

  it('renders snippets that use form/doc/stylesheet and a render inside a {% liquid %} block', async () => {
    const files = [
      f('layout/theme.liquid', LAYOUT),
      f('templates/index.json', JSON.stringify({ sections: { m: { type: 'main' } }, order: ['m'] })),
      f('sections/main.liquid', "{% liquid\n  assign x = 1\n  render 'card'\n%}"),
      f('snippets/card.liquid', "{% doc %}@param a{% enddoc %}{% form 'product', product %}<button>Add</button>{% endform %}{% stylesheet %}.a{color:red}{% endstylesheet %}"),
    ];
    const html = await renderThemePreview(files);
    expect(html).toContain('<button>Add</button>');
    expect(html).toContain('<style>.a{color:red}</style>');
    expect(html).not.toContain('@param');
  });

  it('exposes section.blocks as an ordered array and supports content_for blocks (nested) and static blocks', async () => {
    const files = [
      f('layout/theme.liquid', LAYOUT),
      f('templates/index.json', JSON.stringify({
        sections: { m: { type: 'main', blocks: { b1: { type: 'row', blocks: { c1: { type: 'leaf', settings: { t: 'one' } }, c2: { type: 'leaf', settings: { t: 'two' } } }, block_order: ['c1', 'c2'] } }, block_order: ['b1'] } },
        order: ['m'],
      })),
      f('sections/main.liquid', "[{% for block in section.blocks %}{{ block.type }}:{{ block.id }}{% endfor %}]{% content_for 'blocks' %}{% content_for 'block', type: 'leaf', id: 'static-1' %}"),
      f('blocks/row.liquid', '<row>{% content_for "blocks" %}</row>'),
      f('blocks/leaf.liquid', '<leaf>{{ block.settings.t }}|{{ block.id }}</leaf>'),
    ];
    const html = await renderThemePreview(files);
    expect(html).toContain('[row:b1]');
    expect(html).toContain('<row><leaf>one|c1</leaf>\n<leaf>two|c2</leaf></row>'.replace('\n', ''));
    expect(html).toContain('<leaf>|static-1</leaf>');
  });
});

describe('what real theme JavaScript and templates rely on', () => {
  const layout = f('layout/theme.liquid', '<html><head>{{ content_for_header }}</head><body>{{ content_for_layout }}</body></html>');
  const product = { id: 1, handle: 'mug', url: '/products/mug', title: 'Mug', vendor: 'Acme', images: ['https://x.test/a.jpg', 'https://x.test/b.jpg'], variants: [{ id: 5, price: 100 }] };

  it('gives products Shopify media fields (featured_media, media) and the Shopify global for theme scripts', async () => {
    const html = await renderThemePreview([
      layout,
      f('templates/product.liquid', '[{{ product.featured_media.src }}|{{ product.media.size }}|{{ product.featured_media.preview_image.width }}]'),
    ], { product, request: { page_type: 'product' } }, '/products/mug');
    expect(html).toContain('[https://x.test/a.jpg|2|1000]');
    expect(html).toContain('window.Shopify=');
  });

  it('evaluates Liquid / dynamic sources stored in settings and wraps sections like Shopify', async () => {
    const html = await renderThemePreview([
      layout,
      f('templates/product.json', JSON.stringify({ sections: { main: { type: 'main', settings: { text: '{{ product.vendor }}' } } }, order: ['main'] })),
      f('sections/main.liquid', '<b>{{ section.settings.text }}</b>'),
    ], { product, request: { page_type: 'product' } }, '/products/mug');
    expect(html).toContain('<b>Acme</b>');
    expect(html).toContain('id="shopify-section-main" class="shopify-section"');
  });

  it('supports inline_asset_content and preload_tag instead of printing their input', async () => {
    const html = await renderThemePreview([
      layout,
      f('templates/index.liquid', "{{ 'icon.svg' | inline_asset_content }}{{ 'a.css' | asset_url | preload_tag: as: 'style' }}"),
      f('assets/icon.svg', '<svg id="i"></svg>'),
      f('assets/a.css', 'a{}'),
    ]);
    expect(html).toContain('<svg id="i"></svg>');
    expect(html).toContain('<link rel="preload"');
  });

  it('lets the browser load theme assets from the API origin (CSP), not only data: URIs', async () => {
    const html = await renderThemePreview([layout, f('templates/index.liquid', 'x')]);
    expect(html).toMatch(/style-src 'unsafe-inline' data: https?:\/\//);
    expect(html).toMatch(/font-src data: https?:\/\//);
    expect(html).toMatch(/script-src 'unsafe-inline' data: https?:\/\//);
  });

  it('turns a theme script\'s fetch to the Shopify Cart AJAX endpoints into a solvexo:cart-ajax postMessage, since the sandboxed iframe has no network access', async () => {
    const html = await renderThemePreview([layout, f('templates/index.liquid', 'x')]);
    expect(html).toContain("send({type:'solvexo:cart-ajax',id:id,action:action,payload:payload})");
    // The browser's own regex literal must end up with a SINGLE backslash before each slash/dot (one level of
    // unescaping already happened when the outer `bridge` template literal was evaluated on the server).
    expect(html).toContain("var m=/^\\/cart\\/(add|change|update|clear)\\.js$/.exec(url.pathname)");
    expect(html).toContain("url.pathname==='/cart.js'?[null,'get']");
    expect(html).toContain("if((m.type==='solvexo:cart-ajax-reply'||m.type==='solvexo:store-ajax-reply')&&cartAjaxPending[m.id])");
  });
});

describe('Shopify image_tag and snippet visibility', () => {
  const LAYOUT2 = '<html><body>{{ content_for_layout }}</body></html>';
  it('image_tag writes class, loading, width and a srcset from named arguments (they used to become the alt text)', async () => {
    const files = [
      f('layout/theme.liquid', LAYOUT2),
      f('templates/index.json', JSON.stringify({ sections: { m: { type: 'main' } }, order: ['m'] })),
      f('sections/main.liquid', "{{ 'https://images.pexels.com/photos/1/p.jpeg?w=1200' | image_tag: class: 'hero', loading: 'lazy', width: 600, widths: '300, 600', alt: 'A hero' }}"),
    ];
    const html = await renderThemePreview(files);
    expect(html).toContain('alt="A hero"');
    expect(html).toContain('class="hero"');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('width="600"');
    expect(html).toContain('srcset="https://images.pexels.com/photos/1/p.jpeg?w=300 300w, https://images.pexels.com/photos/1/p.jpeg?w=600 600w"');
    expect(html).not.toContain('alt="loading,lazy"');
  });

  it('refuses event-handler attributes and odd attribute names in image_tag', async () => {
    const files = [
      f('layout/theme.liquid', LAYOUT2),
      f('templates/index.json', JSON.stringify({ sections: { m: { type: 'main' } }, order: ['m'] })),
      f('sections/main.liquid', "{{ 'https://x.test/a.jpg' | image_tag: onerror: 'alert(1)', 'bad name': 'x', data-id: 'ok' }}"),
    ];
    const html = await renderThemePreview(files);
    expect(html).not.toMatch(/onerror/i);
    expect(html).toContain('data-id="ok"');
  });

  it('a snippet rendered from a section can read section.id and settings without being passed them (as in Shopify)', async () => {
    const files = [
      f('layout/theme.liquid', LAYOUT2),
      f('templates/index.json', JSON.stringify({ sections: { m: { type: 'main' } }, order: ['m'] })),
      f('sections/main.liquid', "{% render 'inner' %}"),
      f('snippets/inner.liquid', 'ID=[{{ section.id }}] SHOP=[{{ shop.name }}]'),
    ];
    const html = await renderThemePreview(files, { shop: { name: 'Atelier' } });
    expect(html).toContain('ID=[m]');
    expect(html).toContain('SHOP=[Atelier]');
  });
});

describe('static blocks and repeated inline assets', () => {
  const LAYOUT3 = '<html><body>{{ content_for_layout }}</body></html>';
  it('a static block keeps its own children: {% content_for "blocks" %} inside it does not render the whole section again', async () => {
    const template = { sections: { m: { type: 'main', blocks: { f: { type: 'filt', settings: {} }, card: { type: 'card', settings: {}, blocks: { t: { type: 'title', settings: {} } }, block_order: ['t'] } }, block_order: [] } }, order: ['m'] };
    const files = [
      f('layout/theme.liquid', LAYOUT3),
      f('templates/index.json', JSON.stringify(template)),
      f('sections/main.liquid', "{% content_for 'block', type: 'filt', id: 'f' %}{% for i in (1..3) %}{% content_for 'block', type: 'card', id: 'card' %}{% endfor %}"),
      f('blocks/filt.liquid', '[FILTERS]'),
      f('blocks/card.liquid', '[CARD {% content_for "blocks" %}]'),
      f('blocks/title.liquid', '(TITLE)'),
    ];
    const html = await renderThemePreview(files);
    expect(html.split('[FILTERS]').length - 1).toBe(1);
    expect(html.split('[CARD (TITLE)]').length - 1).toBe(3);
  });

  it('drops an inline style/script block that is identical to an earlier one, but keeps short, src and JSON blocks', () => {
    const css = '.a{color:red}'.repeat(40);
    const html = `<style>${css}</style><p>x</p><style>${css}</style><style>.b{}</style><style>.b{}</style><script src="/a.js"></script><script src="/a.js"></script><script type="application/json">${'{"a":1}'.repeat(60)}</script><script type="application/json">${'{"a":1}'.repeat(60)}</script>`;
    const out = dedupeInlineAssets(html);
    expect(out.split(css).length - 1).toBe(1);
    expect(out.split('.b{}').length - 1).toBe(2);
    expect(out.split('src="/a.js"').length - 1).toBe(2);
    expect(out.split('application/json').length - 1).toBe(2);
  });
});

describe('content_for block arguments', () => {
  it('passes extra named arguments to the block as variables and works out closest.* settings per use', async () => {
    const template = { sections: { m: { type: 'main', blocks: { card: { type: 'card', settings: {}, blocks: { t: { type: 'txt', settings: { text: 'Item: {{ closest.thing }}' } } }, block_order: ['t'] } }, block_order: [] } }, order: ['m'] };
    const files = [
      f('layout/theme.liquid', '<html><body>{{ content_for_layout }}</body></html>'),
      f('templates/index.json', JSON.stringify(template)),
      f('sections/main.liquid', "{% assign things = 'A,B' | split: ',' %}{% for x in things %}{% content_for 'block', type: 'card', id: 'card', label: x, closest.thing: x %}{% endfor %}"),
      f('blocks/card.liquid', '<p>label=[{{ label }}]</p>{% content_for "blocks" %}'),
      f('blocks/txt.liquid', '<i>{{ block.settings.text }}</i>'),
    ];
    const html = await renderThemePreview(files);
    expect(html).toContain('label=[A]');
    expect(html).toContain('label=[B]');
    expect(html).toContain('Item: A');
    expect(html).toContain('Item: B');
  });
});

describe('collection list page', () => {
  it('/collections uses templates/list-collections and loops over every collection', async () => {
    const files = [
      f('layout/theme.liquid', '<html><body>{{ content_for_layout }}</body></html>'),
      f('templates/list-collections.json', JSON.stringify({ sections: { m: { type: 'lc' } }, order: ['m'] })),
      f('templates/index.json', JSON.stringify({ sections: { m: { type: 'lc' } }, order: ['m'] })),
      f('sections/lc.liquid', 'PAGE={{ request.page_type }}{% for c in collections %}[{{ c.title }}]{% endfor %}ALL={{ collections.all.title }}'),
    ];
    const html = await renderThemePreview(files, { request: { page_type: 'list-collections' }, collections: Object.assign([{ title: 'Summer', handle: 'summer' }, { title: 'Winter', handle: 'winter' }], { all: { title: 'All products' } }) }, '/collections');
    expect(html).toContain('[Summer][Winter]');
    expect(html).toContain('ALL=All products');
  });
});

describe('block / partial tags and newer Shopify filters', () => {
  it('{% block %} renders blocks/<name>.liquid with its arguments and the enclosed markup as content; {% partial %} prints its body', async () => {
    const files = [
      f('layout/theme.liquid', '<html><body>{{ content_for_layout }}</body></html>'),
      f('templates/index.liquid', "{% block 'box', tag: 'div', tips: ['a', 'b'] %}Inside {% partial 'p' %}[partial]{% endpartial %}{% endblock %}"),
      f('blocks/box.liquid', '<{{ tag }} class="box" data-n="{{ tips.size }}">{{ content }}</{{ tag }}>'),
    ];
    const html = await renderThemePreview(files);
    expect(html).toContain('<div class="box" data-n="2">Inside [partial]</div>');
  });

  it('format_code, money_amount and unit_price_with_measurement', async () => {
    const files = [
      f('layout/theme.liquid', '<html><body>{{ content_for_layout }}</body></html>'),
      f('templates/index.liquid', "{{ 'abcd1234efgh5678' | format_code }}|{{ 2500 | money_amount }}|{{ 500 | unit_price_with_measurement: m }}"),
    ];
    const html = await renderThemePreview(files, { m: { reference_value: 100, reference_unit: 'ml' } });
    expect(html).toContain('ABCD 1234 EFGH 5678|25.00|');
    expect(html).toMatch(/\/ 100 ml/);
  });
});
