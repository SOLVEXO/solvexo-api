import { pickEmptyCategoryIds } from './empty-category.util';

describe('pickEmptyCategoryIds', () => {
  const tree = [
    { _id: 'meat', parentId: null },
    { _id: 'beef', parentId: 'meat' },
    { _id: 'mutton', parentId: 'meat' },
    { _id: 'bakery', parentId: null },
  ];

  it('a product in a sub-category also fills its parent', () => {
    const empty = pickEmptyCategoryIds(tree, new Set(['beef']));
    expect([...empty].sort()).toEqual(['bakery', 'mutton']);
  });

  it('a product in the parent does not fill the sub-categories', () => {
    const empty = pickEmptyCategoryIds(tree, new Set(['meat']));
    expect([...empty].sort()).toEqual(['bakery', 'beef', 'mutton']);
  });
});
