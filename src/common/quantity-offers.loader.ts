import { effectiveTiers, offerAllowedFor, QuantityTier, StoreQuantityOffer } from './quantity-offers.util';

export interface OfferContext { offer: StoreQuantityOffer | null; collectionProductIds: Set<string> }

/** Loads the store-wide offer once (+ the product ids of its chosen collections) so a cart/checkout can resolve many lines. */
export async function loadOfferContext(repos: { storeModel: any; collectionModel: any }, storeId: string): Promise<OfferContext> {
  const st: any = await repos.storeModel.findById(storeId).select('quantityOffers').lean();
  const offer: StoreQuantityOffer | null = st?.quantityOffers?.enabled && st.quantityOffers.tiers?.length ? st.quantityOffers : null;
  const ids = new Set<string>();
  if (offer?.collectionIds?.length) {
    const cols: any[] = await repos.collectionModel.find({ storeId, _id: { $in: offer.collectionIds }, isDelete: false }).select('productIds').lean();
    for (const c of cols) for (const p of c.productIds ?? []) ids.add(String(p));
  }
  return { offer, collectionProductIds: ids };
}

/** The tiers that apply to one product ([] when none, or when the product is pay-what-you-want). */
export function tiersForProduct(product: any, ctx: OfferContext): QuantityTier[] {
  if (!product || !offerAllowedFor(product)) return [];
  return effectiveTiers(product, ctx.offer, ctx.collectionProductIds.has(String(product._id)));
}
