import { checkArgs, countLegacy, findDuplicateGroups } from '../../scripts/report-duplicate-barcodes';

describe('report-duplicate-barcodes (pure parts)', () => {
  it('groups live variants sharing (store, barcode); ignores deleted, other stores, blanks and missing storeId', () => {
    const g = findDuplicateGroups([
      { _id: 1, storeId: 's1', barcode: 'A', sku: 'x' }, { _id: 2, storeId: 's1', barcode: 'A', sku: 'y' }, { _id: 3, storeId: 's2', barcode: 'A' },
      { _id: 4, storeId: 's1', barcode: 'B' }, { _id: 5, storeId: 's1', barcode: 'B', isDelete: true },
      { _id: 6, storeId: 's1', barcode: '' }, { _id: 7, storeId: 's1', barcode: '' }, { _id: 8, storeId: null, barcode: 'C' }, { _id: 9, storeId: null, barcode: 'C' },
    ]);
    expect(g).toEqual([{ storeId: 's1', barcode: 'A', variants: [{ id: '1', sku: 'x' }, { id: '2', sku: 'y' }] }]);
  });
  it('refuses any argument (it is read-only)', () => {
    expect(() => checkArgs([])).not.toThrow();
    expect(() => checkArgs(['--fix'])).toThrow(/read-only/);
  });
  it('counts empty-string barcodes, legacy null-storeId variants and archived variants that kept a barcode (live rows only)', () => {
    expect(countLegacy([
      { _id: 1, storeId: 's1', barcode: '' }, { _id: 2, storeId: 's1', barcode: '', isDelete: true },
      { _id: 3, storeId: null, barcode: 'X' }, { _id: 4, barcode: null }, { _id: 5, storeId: '', barcode: '' },
      { _id: 6, storeId: 's1', barcode: 'A', status: 'archived' }, { _id: 7, storeId: 's1', barcode: null, status: 'archived' },
    ])).toEqual({ emptyString: 2, nullStore: 3, nullStoreWithBarcode: 1, archivedWithBarcode: 1 });
  });
});
