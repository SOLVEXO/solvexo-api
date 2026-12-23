import { hasVariantOptions, reconcileVariantImages, removedImages } from './variant-images.util';

describe('variant photos live in the product gallery', () => {
  it('a simple product\'s hidden default variant keeps no photos', () => {
    const r = reconcileVariantImages(['a', 'b'], [{ options: [], images: ['stray'] }]);
    expect(r.variantImages).toEqual([[]]);
    expect(r.images).toEqual(['a', 'b']);
  });

  it('a variant photo missing from the gallery is added to it, nothing is duplicated', () => {
    const r = reconcileVariantImages(['a'], [
      { options: [{ name: 'Color', value: 'Red' }], images: ['a', 'r1'] },
      { options: [{ name: 'Color', value: 'Blue' }], images: ['r1', 'b1'] },
    ]);
    expect(r.images).toEqual(['a', 'r1', 'b1']);
    expect(r.variantImages).toEqual([['a', 'r1'], ['r1', 'b1']]);
  });

  it('a variant without photos stays without photos', () => {
    const r = reconcileVariantImages(['a'], [{ options: [{ name: 'Size', value: 'S' }] }]);
    expect(r.variantImages).toEqual([[]]);
    expect(r.images).toEqual(['a']);
  });

  it('knows what left the gallery and what counts as an option', () => {
    expect(removedImages(['a', 'b', 'c'], ['b'])).toEqual(['a', 'c']);
    expect(hasVariantOptions({ options: [] })).toBe(false);
    expect(hasVariantOptions({ options: [{ name: 'x', value: 'y' }] })).toBe(true);
    expect(hasVariantOptions(null)).toBe(false);
  });
});
