/* eslint-disable prettier/prettier */
import { matchStoreCategory, newCategoryNameFor } from './store-move.util';

const all = [
  { _id: 'acc', name: 'Accessories', parentId: null },
  { _id: 'acc-kafan', name: 'Kafan', parentId: 'acc' },
  { _id: 'dars', name: 'Dars e Nizami', parentId: null },
  { _id: 'dars-en', name: 'English', parentId: 'dars' },
  { _id: 'islahi', name: 'Islahi Books', parentId: null },
  { _id: 'islahi-en', name: 'English', parentId: 'islahi' },
  { _id: 'islahi-urdu', name: 'Urdu', parentId: 'islahi' },
  { _id: 'orphan', name: 'Lost', parentId: 'gone' },
];

describe('placing a moved product under the store’s own categories', () => {
  it('a main category the product names wins, with the subcategory of it the product also names', () => {
    expect(matchStoreCategory(all, ['English', 'Islahi Books'])).toEqual({ categoryId: 'islahi', subCategoryId: 'islahi-en' });
    expect(matchStoreCategory(all, ['islahi books'])).toEqual({ categoryId: 'islahi', subCategoryId: null });
    expect(matchStoreCategory(all, ['Accessories', 'Urdu'])).toEqual({ categoryId: 'acc', subCategoryId: null }); // Urdu is not under Accessories
  });

  it('a subcategory name only one subcategory has brings its main category; a shared one does not guess', () => {
    expect(matchStoreCategory(all, ['Kafan'])).toEqual({ categoryId: 'acc', subCategoryId: 'acc-kafan' });
    expect(matchStoreCategory(all, ['English'])).toBeNull(); // two subcategories are called English
    expect(matchStoreCategory(all, ['Lost'])).toBeNull(); // its main category is gone
  });

  it('ignores Uncategorized and case, and names the new main category after the first real category', () => {
    expect(matchStoreCategory(all, ['Uncategorized'])).toBeNull();
    expect(matchStoreCategory(all, ['Uncategorized', 'ACCESSORIES'])).toEqual({ categoryId: 'acc', subCategoryId: null });
    expect(newCategoryNameFor(['Uncategorized', ' Tasbeeh '])).toBe('Tasbeeh');
    expect(newCategoryNameFor([])).toBe('Products');
    expect(newCategoryNameFor(['x'.repeat(200)])).toHaveLength(120);
  });
});
