/* eslint-disable prettier/prettier */
/** Small WooCommerce / WordPress samples shared by the WooCommerce move's specs (REST shapes, a product CSV export, a WXR file). */

export const wooSimple = (over: any = {}) => ({
  id: 101, name: 'Blue Pen', slug: 'blue-pen', permalink: 'https://shop.example.com/product/blue-pen/', type: 'simple', status: 'publish',
  description: '<p>Smooth ink</p>', short_description: '<p>A <b>blue</b> pen</p>', sku: 'PEN-B',
  price: '1.50', regular_price: '2.00', sale_price: '1.50', tax_status: 'taxable',
  manage_stock: true, stock_quantity: 7, stock_status: 'instock', backorders: 'no', weight: '20', dimensions: { length: '14', width: '1', height: '1' },
  categories: [{ id: 15, name: 'Pens', slug: 'pens' }], tags: [{ id: 3, name: 'writing' }],
  images: [{ id: 9, src: 'https://shop.example.com/wp-content/uploads/pen.jpg' }],
  meta_data: [{ key: '_yoast_wpseo_title', value: 'Blue pen | Pens & Co' }, { key: '_yoast_wpseo_metadesc', value: '%%excerpt%%' }],
  ...over,
});

export const wooVariable = (over: any = {}) => ({
  id: 200, name: 'Hoodie', permalink: 'https://shop.example.com/product/hoodie/', type: 'variable', status: 'publish', description: 'Warm',
  price: '30', regular_price: '', sale_price: '', manage_stock: true, stock_quantity: 12, stock_status: 'instock', backorders: 'notify',
  categories: [{ id: 16, name: 'Clothing' }], tags: [], images: [{ src: 'https://shop.example.com/hoodie.jpg' }],
  attributes: [{ id: 1, name: 'Colour', variation: true, options: ['Blue', 'Red'] }, { id: 0, name: 'Material', variation: false, options: ['Cotton'] }],
  _variations: [
    { id: 201, sku: 'HD-BLU', price: '30.00', regular_price: '35.00', sale_price: '30.00', manage_stock: true, stock_quantity: 4, stock_status: 'instock', backorders: 'no', attributes: [{ id: 1, name: 'Colour', option: 'Blue' }], image: { src: 'https://shop.example.com/hoodie-blue.jpg' }, menu_order: 1 },
    { id: 202, sku: 'HD-RED', price: '30.00', regular_price: '30.00', sale_price: '', manage_stock: 'parent', stock_quantity: null, stock_status: 'instock', backorders: 'notify', attributes: [{ id: 1, name: 'Colour', option: 'Red' }], menu_order: 2 },
    { id: 203, sku: 'HD-OFF', price: '30.00', status: 'private', attributes: [{ id: 1, name: 'Colour', option: 'Green' }], menu_order: 3 },
  ],
  ...over,
});

export const wooOrder = (over: any = {}) => ({
  id: 555, number: '1001', status: 'completed', currency: 'PKR', customer_id: 9,
  date_created: '2025-03-01T15:00:00', date_created_gmt: '2025-03-01T10:00:00', date_paid_gmt: '2025-03-01T10:05:00', date_completed_gmt: '2025-03-05T10:00:00',
  discount_total: '0.50', shipping_total: '0.50', total_tax: '0.00', total: '3.00', customer_note: 'Ring the bell',
  payment_method: 'cod', payment_method_title: 'Cash on delivery',
  billing: { first_name: 'Ali', last_name: 'Khan', email: 'Ali@Example.com', phone: '+92300', address_1: '1 Main St', city: 'Karachi', state: 'SD', postcode: '74000', country: 'PK' },
  shipping: { first_name: 'Ali', last_name: 'Khan', address_1: '1 Main St', city: 'Karachi', state: 'SD', postcode: '74000', country: 'PK' },
  line_items: [{ id: 1, name: 'Blue Pen', product_id: 101, variation_id: 0, quantity: 2, subtotal: '3.00', total: '2.50', sku: 'PEN-B', price: 1.5, image: { src: 'https://shop.example.com/pen.jpg' } }],
  fee_lines: [], coupon_lines: [{ code: 'eid10', discount: '0.50' }], refunds: [],
  ...over,
});

/** A WooCommerce product export (Products → Export), as WooCommerce writes it: one row per product and per variation. */
export const WOO_CSV = [
  '﻿ID,Type,SKU,Name,Published,"Is featured?","Visibility in catalog","Short description",Description,"Date sale price starts","Date sale price ends","Tax status","In stock?",Stock,"Backorders allowed?","Weight (kg)","Length (cm)","Width (cm)","Height (cm)","Sale price","Regular price",Categories,Tags,Images,Parent,Position,"Attribute 1 name","Attribute 1 value(s)","Attribute 1 visible","Attribute 1 global","Attribute 2 name","Attribute 2 value(s)","Attribute 2 visible","Attribute 2 global"',
  '101,simple,PEN-B,"Blue Pen",1,0,visible,"A blue pen","Smooth ink.\\nWrites well.",,,taxable,1,7,0,0.02,14,1,1,1.50,2.00,"Stationery > Pens","writing, office",https://shop.example.com/pen.jpg,,0,,,,,,,,',
  '200,variable,HD,Hoodie,1,0,visible,,Warm,,,taxable,1,,0,0.5,,,,,,"Clothing, Sale \\, Clearance",,"https://shop.example.com/hoodie.jpg, https://shop.example.com/hoodie-back.jpg",,0,Colour,"Blue, Red",1,1,Material,Cotton,1,0',
  '201,variation,HD-BLU,"Hoodie - Blue",1,0,visible,,,,,taxable,1,4,0,,,,,30,35,,,https://shop.example.com/hoodie-blue.jpg,id:200,1,Colour,Blue,,1,,,,',
  '202,variation,HD-RED,"Hoodie - Red",1,0,visible,,,,,taxable,0,,0,,,,,,30,,,,HD,2,Colour,Red,,1,,,,',
  '203,variation,HD-X,"Lost variation",1,0,visible,,,,,taxable,1,,0,,,,,,30,,,,id:999,3,Colour,Green,,1,,,,',
  '300,"simple, downloadable, virtual",EBOOK,"Pen Guide",-1,0,visible,,Guide,,,none,1,,0,,,,,,5.00,,,,,0,,,,,,,,',
].join('\n');

/** A WordPress export file (Tools → Export), trimmed to what matters. */
export const WXR = `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0" xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:wp="http://wordpress.org/export/1.2/">
<channel>
  <title>Pens &amp; Co</title>
  <link>https://shop.example.com</link>
  <wp:base_blog_url>https://shop.example.com</wp:base_blog_url>
  <wp:category><wp:term_id>2</wp:term_id><wp:category_nicename><![CDATA[news]]></wp:category_nicename><wp:cat_name><![CDATA[News]]></wp:cat_name></wp:category>
  <item>
    <title><![CDATA[About us]]></title>
    <link>https://shop.example.com/about-us/</link>
    <dc:creator><![CDATA[admin]]></dc:creator>
    <content:encoded><![CDATA[<!-- wp:paragraph --><p>We make pens &amp; ink.</p><!-- /wp:paragraph -->]]></content:encoded>
    <excerpt:encoded><![CDATA[]]></excerpt:encoded>
    <wp:post_id>10</wp:post_id>
    <wp:post_name><![CDATA[about-us]]></wp:post_name>
    <wp:status><![CDATA[publish]]></wp:status>
    <wp:post_type><![CDATA[page]]></wp:post_type>
  </item>
  <item>
    <title>Eid sale &amp; more</title>
    <link>https://shop.example.com/2024/04/eid-sale/</link>
    <dc:creator><![CDATA[sara]]></dc:creator>
    <content:encoded><![CDATA[<h2>Big sale</h2><p>Everything ]]]]><![CDATA[> half price.</p>]]></content:encoded>
    <excerpt:encoded><![CDATA[Half price]]></excerpt:encoded>
    <wp:post_id>12</wp:post_id>
    <wp:post_name><![CDATA[eid-sale]]></wp:post_name>
    <wp:status><![CDATA[draft]]></wp:status>
    <wp:post_type><![CDATA[post]]></wp:post_type>
    <category domain="category" nicename="news"><![CDATA[News]]></category>
    <category domain="post_tag" nicename="eid"><![CDATA[eid]]></category>
    <wp:postmeta><wp:meta_key><![CDATA[_thumbnail_id]]></wp:meta_key><wp:meta_value><![CDATA[30]]></wp:meta_value></wp:postmeta>
  </item>
  <item>
    <title>cover</title>
    <wp:post_id>30</wp:post_id>
    <wp:post_type><![CDATA[attachment]]></wp:post_type>
    <wp:status><![CDATA[inherit]]></wp:status>
    <wp:attachment_url><![CDATA[https://shop.example.com/wp-content/uploads/cover.jpg]]></wp:attachment_url>
  </item>
  <item>
    <title>Old draft in the bin</title>
    <wp:post_id>13</wp:post_id>
    <wp:status><![CDATA[trash]]></wp:status>
    <wp:post_type><![CDATA[post]]></wp:post_type>
  </item>
  <item>
    <title>A product</title>
    <wp:post_id>101</wp:post_id>
    <wp:status><![CDATA[publish]]></wp:status>
    <wp:post_type><![CDATA[product]]></wp:post_type>
  </item>
</channel>
</rss>`;
