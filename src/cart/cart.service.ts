import { preorderCanFill, preorderPublicView } from '../common/preorder.util';
import { isPayWhatYouWant, resolvePayWhatYouWantPrice } from '../common/pay-what-you-want.util';
import { loadOfferContext, tiersForProduct } from '../common/quantity-offers.loader';
import { pickTier, tierUnitPrice } from '../common/quantity-offers.util';
import { availableStock } from '../common/stock-availability.util';
import { omitCostPrice } from '../common/product-cost-visibility.util';
import { publicDigitalView } from '../products/digital-input.util';
import {
  Injectable,
  Optional,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';

import { isPurchasableOnline } from '@/common/stock-availability.util';
import { DatabaseService } from '@/database/databaseservice';
import { AddToCartDto } from './dto/add-to-cart.dto';
import { MembersGateService } from '../memberships/members-gate.service';
import { TicketsService } from '../tickets/tickets.service';
import { B2BContextService } from '../b2b/b2b-context.service';
import { DiscountsService } from '../discounts/discounts.service';
import { normalizeGiftRecipient, sameRecipient } from '../common/gift-card-recipient.util';
import { pickBestAutoDiscount } from '../discounts/auto-discount.util';
import { productsInCollections } from '../checkout/coupon-targets.util';

/** A buyer's copy of a variant: never the seller's cost price. */
function buyerVariant(v: any) {
  return v ? omitCostPrice(v.toObject ? v.toObject() : v) : v;
}

/** A buyer's copy of a product: digital files and links stay private. */
function buyerProduct(p: any) {
  if (!p) return p;
  const plain = p.toObject ? p.toObject() : p;
  return plain.digital ? { ...plain, digital: publicDigitalView(plain.digital) } : plain;
}

@Injectable()
export class CartService {
  constructor(
    private readonly databaseService: DatabaseService,
    // Wholesale prices in the cart view and the wholesale-only store gate; retail buyers are unaffected.
    @Optional() private readonly b2bContext?: B2BContextService,
    // "Members only" products: only members of the product's plan can put it in a cart (checkout checks again).
    @Optional() private readonly membersGate?: MembersGateService,
    // Seat blocks with their own price show that price in the cart (checkout recomputes it).
    @Optional() private readonly tickets?: TicketsService,
    // The store's automatic discount, shown in the cart as an estimate (checkout takes the real amount off).
    @Optional() private readonly discounts?: DiscountsService,
  ) {}

  async addToCart(userId: string, storeId: string, dto: AddToCartDto) {
    try {
      const cartModel = this.databaseService.repositories.cartModel;
      const productModel = this.databaseService.repositories.productModel;
      const variantModel =
        this.databaseService.repositories.productVariantModel;

      const quantity = dto.quantity ?? 1;
      if (!Number.isInteger(quantity) || quantity < 1) {
        throw new BadRequestException('Quantity must be a positive whole number');
      }

      // Wholesale-only store: only approved company buyers can buy.
      if (this.b2bContext) {
        const st: any = await this.databaseService.repositories.storeModel.findById(storeId).select('wholesaleOnly').lean();
        if (st?.wholesaleOnly && !(await this.b2bContext.getContext(storeId, String(userId)))) {
          throw new BadRequestException('This store sells to approved wholesale customers only. Apply for a wholesale account first.');
        }
      }

      // 1️⃣ Get product — must be live and belong to THIS store, otherwise a
      // buyer could put another store's (or a draft/deleted) product in this
      // store's cart.
      const product = await productModel
        .findOne({ _id: dto.productId, isDelete: false })
        .lean();
      if (!product || product.status !== 'active' || product.storeId !== storeId) {
        throw new BadRequestException('Product not found');
      }

      if ((product as any).requiresPlan && this.membersGate) {
        await this.membersGate.assertCanBuy(storeId, String((product as any).requiresPlan), String(userId), String(product.name));
      }

      // 2️⃣ Get variant — must be an active variant of that product
      const variant = await variantModel
        .findOne({ _id: dto.productVariantId, isDelete: false })
        .lean();
      if (
        !variant ||
        variant.status !== 'active' ||
        String(variant.productId) !== String(product._id)
      ) {
        throw new BadRequestException('Product variant not found');
      }

      // Sold out (or oversold negative) physical variants can't be put in a cart — checkout re-checks, but failing here is kinder.
      // ...except a pre-order variant: checkout lets it fill what stock cannot (and the cart already shows the pre-order notice).
      if (product.type === 'physical' && !isPurchasableOnline(variant as any, quantity) && !preorderCanFill((variant as any).preorder)) {
        throw new BadRequestException('This item is out of stock');
      }

      // 3️⃣ find cart — scoped to this store, so the same buyer's cart on a
      // different store's subdomain is a separate document
      let cart = await cartModel.findOne({ userId, storeId, isDelete: false });

      // 4️⃣ prepare cart item
      // Variant images are optional overrides — most variants have none, so
      // fall back to the product's images or the cart renders imageless items.
      const itemImages =
        variant.images && variant.images.length > 0
          ? variant.images
          : product.images || [];

      // "Name your price": validate the amount now (a clear error at the add button); checkout validates it again.
      const pwywOn = isPayWhatYouWant(product);
      const customAmount = pwywOn ? resolvePayWhatYouWantPrice(product, dto.customAmount, variant.price) : null;
      if (pwywOn && quantity !== 1) throw new BadRequestException(`"${product.name}" can be bought one at a time.`);

      const isGiftCardProduct = !!(product as any).digital?.giftCard?.enabled;
      const giftRecipient = isGiftCardProduct ? normalizeGiftRecipient(dto.giftRecipient) : null;

      const newItem = {
        giftRecipient,
        customAmount: pwywOn && dto.customAmount !== undefined && dto.customAmount !== null ? customAmount : null,
        productId: dto.productId,
        productVariantId: dto.productVariantId,
        name: product.name,
        quantity,
        price: variant.price,
        currency: variant.currency ?? null,
        images: itemImages,
        options: variant.options ?? [],
      };

      // 5️⃣ create cart if not exists
      if (!cart) {
        cart = await cartModel.create({
          userId,
          storeId,
          items: [newItem],
        });

        return {
          message: 'Cart created and item added successfully',
          data: cart,
        };
      }

      // 6️⃣ check existing item
      const existingIndex = cart.items.findIndex(
        (item) =>
          item.productId === dto.productId &&
          item.productVariantId === dto.productVariantId,
      );

      if (existingIndex > -1) {
        // One cart line per gift card value, so it can only go to one person per order.
        if (isGiftCardProduct && !sameRecipient((cart.items[existingIndex] as any).giftRecipient, giftRecipient)) {
          throw new BadRequestException('This gift card is already in your cart for someone else. Check out first, or remove it from the cart to change who gets it.');
        }
        if (pwywOn) {
          // one unit only: adding it again just changes the amount
          (cart.items[existingIndex] as any).customAmount = newItem.customAmount;
        } else {
          cart.items[existingIndex].quantity += quantity;
        }
      } else {
        cart.items.push(newItem as any);
      }

      // 7️⃣ save cart
      await cart.save();

      return {
        message: 'Product added to cart successfully',
        data: cart,
      };
    } catch (error: any) {
      throw new BadRequestException(
        error.message || 'Failed to add product to cart',
      );
    }
  }

  async updateCartQuantity(userId: string, storeId: string, requestBody: any) {
    try {
      const cartModel = this.databaseService.repositories.cartModel;

      const { productId, productVariantId, action, quantity } = requestBody;

      const cart = await cartModel.findOne({
        userId,
        storeId,
        isDelete: false,
      });

      if (!cart) {
        throw new BadRequestException('Cart not found');
      }

      const itemIndex = cart.items.findIndex(
        (item) =>
          item.productId === productId &&
          item.productVariantId === productVariantId,
      );

      if (itemIndex === -1) {
        throw new BadRequestException('Item not found in cart');
      }

      // 1️⃣ update quantity
      if (quantity !== undefined) {
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
          throw new BadRequestException('Quantity must be a positive whole number no greater than 999');
        }
        cart.items[itemIndex].quantity = quantity;
      } else if (action === 'increase') {
        if (cart.items[itemIndex].quantity >= 999) {
          throw new BadRequestException('Maximum quantity reached');
        }
        cart.items[itemIndex].quantity += 1;
      } else if (action === 'decrease') {
        if (cart.items[itemIndex].quantity === 1) {
          throw new BadRequestException('Quantity cannot be less than 1');
        }
        cart.items[itemIndex].quantity -= 1;
      } else {
        throw new BadRequestException('Invalid action');
      }

      await cart.save();

      // 2️⃣ sirf updated item return karo
      const updatedItem = cart.items[itemIndex];

      return {
        message: 'Cart quantity updated successfully',
        data: updatedItem,
      };
    } catch (error: any) {
      throw new BadRequestException(
        error.message || 'Failed to update quantity',
      );
    }
  }
  async getCart(userId: string, storeId: string) {
    try {
      // User ka cart find karo (is store ke liye)
      const cart = await this.databaseService.repositories.cartModel.findOne({
        userId,
        storeId,
        isDelete: false,
      });

      // Agar cart nahi mila
      if (!cart) {
        return {
          message: 'Cart is empty',
          data: {
            userId,
            storeId,
            items: [],
            totalItems: 0,
            totalPrice: 0,
          },
        };
      }

      let totalItems = 0;
      let totalPrice = 0;

      // Cart items only snapshot name/price/images — sellerId isn't stored on
      // the item, so every item's product doc is batch-fetched (also backfills
      // `images` for items stored before the add-to-cart image fallback existed).
      const productIds = [
        ...new Set(cart.items.map((item: any) => item.productId)),
      ];
      const products = productIds.length
        ? await this.databaseService.repositories.productModel
            .find({ _id: { $in: productIds } })
            .select('images sellerId status isDelete orderMinQuantity orderMaxQuantity orderQuantityStep isBundle type name payWhatYouWant quantityOffers')
            .lean()
        : [];
      const productById = new Map(
        (products as any[]).map((p) => [p._id.toString(), p]),
      );

      // Pre-order notice per line: only while the variant has an enabled pre-order AND is out of stock.
      const variantIds = [...new Set(cart.items.map((item: any) => item.productVariantId).filter(Boolean))];
      const variantRows: any[] = variantIds.length
        ? await this.databaseService.repositories.productVariantModel
            .find({ _id: { $in: variantIds } })
            .select('stock committedStock damagedStock inTransitStock expiredStock expiryBuckets unlimitedStock preorder price')
            .lean()
        : [];
      const variantById = new Map(variantRows.map((v) => [String(v._id), v]));

      const sellerIds = [
        ...new Set(
          (products as any[]).map((p) => p.sellerId).filter(Boolean),
        ),
      ];
      const sellers = sellerIds.length
        ? await this.databaseService.repositories.sellerModel
            .find({ _id: { $in: sellerIds } })
            .select('name isVerified')
            .lean()
        : [];
      const sellerMap = new Map(
        sellers.map((s: any) => [s._id.toString(), s]),
      );

      // Wholesale buyers see THEIR price (catalog price, volume break, quantity rules) computed on the server from the live variant
      // price; checkout recomputes the same numbers. A line the company may not buy keeps its retail price and carries `b2bError`.
      const b2bCtx = this.b2bContext ? await this.b2bContext.getContext(storeId, String(userId)) : null;
      const b2bEntries = b2bCtx && this.b2bContext ? await this.b2bContext.loadEntries(b2bCtx, variantIds.map(String)) : new Map();

      const offerCtx = await loadOfferContext(this.databaseService.repositories as any, storeId);

      // Events whose chosen seat block has its own price
      const seatPriceByProduct = new Map<string, number>();
      if (this.tickets) {
        for (const it of cart.items) {
          const pr: any = productById.get(it.productId);
          if (!pr?.digital?.ticket?.enabled || !(pr.digital.ticket.seatSections ?? []).some((s: any) => s?.price)) continue;
          try {
            const p = await this.tickets.seatUnitPrice(String(pr.storeId), String(pr._id), String(userId), it.quantity, false);
            if (p !== null) seatPriceByProduct.set(String(it.productId), p);
          } catch { /* the cart still opens; checkout checks it */ }
        }
      }

      // Cart items map karo
      const items = cart.items.map((item) => {
        let unitPrice = item.price;
        let b2bError: string | null = null;
        let b2bBlocked = false;
        if (b2bCtx && this.b2bContext) {
          const variant = variantById.get(String(item.productVariantId));
          const product = productById.get(item.productId);
          if (variant && typeof variant.price === 'number') {
            try {
              unitPrice = this.b2bContext.resolveLine(b2bCtx, b2bEntries, { productName: item.name, product, variantId: String(item.productVariantId), basePrice: variant.price, quantity: item.quantity }).unitPrice;
            } catch (e: any) {
              const res = e?.getResponse?.();
              b2bError = typeof res === 'object' ? res.message : e?.message ?? 'Not available';
              b2bBlocked = !(typeof res === 'object' && res.code === 'B2B_QUANTITY_RULE');
            }
          }
        }
        // "Name your price": the buyer's own amount (never below the seller's minimum; a changed setting falls back safely)
        const pwywProduct = productById.get(item.productId);
        if (isPayWhatYouWant(pwywProduct)) {
          try { unitPrice = resolvePayWhatYouWantPrice(pwywProduct, (item as any).customAmount, variantById.get(String(item.productVariantId))?.price ?? item.price); }
          catch { unitPrice = (pwywProduct as any).payWhatYouWant.minPrice; }
        }
        const seatPrice = seatPriceByProduct.get(String(item.productId));
        if (seatPrice !== undefined) unitPrice = seatPrice;
        // Quantity offer ("2 pcs = 5% off"): server-side, retail buyers only (wholesale and name-your-price keep their own price).
        let quantityOffer: { label: string; qty: number; listUnitPrice: number } | null = null;
        if (!b2bCtx && !isPayWhatYouWant(pwywProduct) && seatPrice === undefined) {
          const base = variantById.get(String(item.productVariantId))?.price;
          const tier = typeof base === 'number' ? pickTier(tiersForProduct(pwywProduct, offerCtx), item.quantity) : null;
          if (tier && typeof base === 'number') {
            const discounted = tierUnitPrice(base, tier);
            if (discounted < base) { quantityOffer = { label: tier.label, qty: tier.qty, listUnitPrice: base }; unitPrice = discounted; }
          }
        }
        // Ek item ka total
        const itemTotal = unitPrice * item.quantity;

        // Overall totals me add karo
        totalItems += item.quantity;
        totalPrice += itemTotal;

        const product = productById.get(item.productId);
        const seller = product
          ? sellerMap.get(product.sellerId?.toString())
          : undefined;

        const images =
          item.images && item.images.length > 0
            ? item.images
            : product?.images || [];

        return {
          productId: item.productId,
          productVariantId: item.productVariantId,

          name: item.name,
          sellerName: seller ? seller.name : null,
          sellerVerified: seller ? !!seller.isVerified : false,

          image: images,
          options: (item as any).options ?? [],

          payWhatYouWant: isPayWhatYouWant(pwywProduct) ? { enabled: true, minPrice: (pwywProduct as any).payWhatYouWant.minPrice } : null,
          quantityOffer,
          unitPrice, // single product price (the buyer's wholesale price for approved company buyers)
          b2bPriced: !!b2bCtx && !b2bError,
          b2bError,
          // Denominated in `item.currency` below (the owning store's
          // baseCurrency at add-to-cart time) — never the buyer's display
          // currency. Was missing from this response entirely, which made
          // the storefront render a native (e.g. PKR) amount next to
          // whatever currency symbol the buyer had selected (e.g. $) —
          // see CartContext.tsx/CartDrawer.tsx's `convert(amount, item.currency)` calls.
          currency: item.currency ?? null,
          quantity: item.quantity, // quantity
          itemTotal: itemTotal, // quantity × price
          // Seller-set order quantity rules, so the cart stepper can follow them.
          orderMinQuantity: product?.orderMinQuantity ?? null,
          orderMaxQuantity: product?.orderMaxQuantity ?? null,
          orderQuantityStep: product?.orderQuantityStep ?? null,
          isBundle: !!(product as any)?.isBundle,
          isGiftCard: !!(product as any)?.digital?.giftCard?.enabled,
          giftRecipient: (item as any).giftRecipient ?? null,
          ...((item as any).giftRecipient ? { options: [...((item as any).options ?? []).map((o: any) => ({ name: o.name, value: o.value })), { name: 'Gift for', value: (item as any).giftRecipient.recipientEmail }] } : {}),
          preorder: (() => { const v = variantById.get(String(item.productVariantId)); return v && !v.unlimitedStock ? preorderPublicView(v.preorder, availableStock(v)) : null; })(),
          // Archived, draft or deleted since it was added: the buyer must remove it before checkout.
          unavailable: !product || (product as any).isDelete === true || (product as any).status !== 'active' || b2bBlocked,
        };
      });

      // Estimate of the store's automatic (no-code) discount: the same selection the checkout uses, run on the cart lines.
      // Checkout recomputes it (market prices, segments, minimum order), so the buyer is told it is an estimate; a
      // failure here never stops the cart from opening.
      let autoDiscount: { amount: number; name: string; currency: string | null } | null = null;
      if (this.discounts) {
        try {
          const byStore = await this.discounts.getActiveDiscountsForStores([storeId]);
          const best = await pickBestAutoDiscount({
            storeId,
            candidates: byStore.get(storeId),
            lines: items
              .filter((i) => !i.unavailable && !i.isGiftCard)
              .map((i) => ({ productId: i.productId, quantity: i.quantity, price: i.unitPrice, totalPrice: i.itemTotal, quantityOfferLabel: i.quantityOffer?.label ?? null })),
            round: (n) => Math.round((n + Number.EPSILON) * 100) / 100,
            loadCategories: async (ids) => {
              const rows = await this.databaseService.repositories.productModel.find({ _id: { $in: ids } }).select('categoryId').lean();
              return new Map((rows as any[]).map((p) => [String(p._id), p.categoryId]));
            },
            loadCollectionProducts: (collectionIds, productIds) => productsInCollections(this.databaseService.repositories, storeId, collectionIds, productIds),
          });
          if (best && best.amount > 0) autoDiscount = { amount: best.amount, name: String(best.discount.name ?? ''), currency: items[0]?.currency ?? null };
        } catch { /* estimate only */ }
      }

      // Final response
      return {
        message: 'Cart fetched successfully',
        data: {
          // Was missing from this response entirely, which made
          // `CartContext.clearCart()`'s `if (!cart?._id ...) return;` guard
          // always fire (every page mount re-fetches the cart through here,
          // overwriting any `_id` a previous addToCart response had set) —
          // the server-side cart was never actually cleared after an order,
          // and the header badge stayed stale until a reload re-fetched it.
          _id: cart._id,
          userId,
          storeId,
          items,
          totalItems,
          totalPrice,
          autoDiscount,
        },
      };
    } catch (error: any) {
      throw new BadRequestException(error.message || 'Failed to fetch cart');
    }
  }

  async removeCartItem(userId: string, storeId: string, requestBody: any) {
    try {
      const cartModel = this.databaseService.repositories.cartModel;

      const { productId, productVariantId } = requestBody;

      const cart = await cartModel.findOne({
        userId,
        storeId,
        isDelete: false,
      });

      if (!cart) {
        throw new BadRequestException('Cart not found');
      }

      // 1️⃣ find item index
      const itemIndex = cart.items.findIndex(
        (item) =>
          item.productId === productId &&
          item.productVariantId === productVariantId,
      );

      if (itemIndex === -1) {
        throw new BadRequestException('Item not found in cart');
      }

      // 2️⃣ remove item
      cart.items.splice(itemIndex, 1);

      // 3️⃣ save cart
      await cart.save();

      return {
        message: 'Item removed from cart successfully',
        data: cart.items, // sirf updated cart items return
      };
    } catch (error: any) {
      throw new BadRequestException(error.message || 'Failed to remove item');
    }
  }

  async clearCart(userId: string, storeId: string) {
    try {
      const cartModel = this.databaseService.repositories.cartModel;

      const cart = await cartModel.findOne({
        userId,
        storeId,
        isDelete: false,
      });

      if (!cart) {
        throw new BadRequestException('Cart not found');
      }

      // 🗑️ sare cart items remove
      cart.items = [];

      await cart.save();

      return {
        message: 'Cart cleared successfully',
        data: cart.items,
      };
    } catch (error: any) {
      throw new BadRequestException(error.message || 'Failed to clear cart');
    }
  }

  async addToWishlist(userId: string, storeId: string, body: any) {
    try {
      const { productId, productVariantId } = body;

      // Product + variant must be live and belong to THIS store — same rule
      // as addToCart, so a wishlist can't hold another store's products.
      const wlProduct = await this.databaseService.repositories.productModel
        .findOne({ _id: productId, isDelete: false })
        .select('storeId status')
        .lean();
      if (!wlProduct || wlProduct.status !== 'active' || wlProduct.storeId !== storeId) {
        throw new BadRequestException('Product not found');
      }
      const wlVariant = await this.databaseService.repositories.productVariantModel
        .findOne({ _id: productVariantId, isDelete: false })
        .select('productId')
        .lean();
      if (!wlVariant || String(wlVariant.productId) !== String(wlProduct._id)) {
        throw new BadRequestException('Product variant not found');
      }

      // 1. check duplicate
      const wishlistItem =
        await this.databaseService.repositories.wishListModel.findOne({
          userId,
          storeId,
          productId,
          productVariantId,
        });

      if (wishlistItem) {
        // 👉 product + variant fetch
        const product =
          await this.databaseService.repositories.productModel.findById(
            productId,
          );
        const variant =
          await this.databaseService.repositories.productVariantModel.findById(
            productVariantId,
          );

        return {
          message: 'Product already in wishlist',
          data: {
            wishlist: wishlistItem,
            product: buyerProduct(product),
            variant: buyerVariant(variant),
          },
        };
      }

      // 2. create wishlist — guarded by a unique index on
      // {userId, storeId, productId, productVariantId} for the race window
      // between the findOne check above and this create() (e.g. a
      // double-tap firing two near-simultaneous requests)
      let newItem;
      try {
        newItem = await this.databaseService.repositories.wishListModel.create(
          { userId, storeId, productId, productVariantId },
        );
      } catch (err: any) {
        if (err?.code === 11000) {
          const existing =
            await this.databaseService.repositories.wishListModel.findOne({
              userId,
              storeId,
              productId,
              productVariantId,
            });
          const product =
            await this.databaseService.repositories.productModel.findById(
              productId,
            );
          const variant =
            await this.databaseService.repositories.productVariantModel.findById(
              productVariantId,
            );
          return {
            message: 'Product already in wishlist',
            data: { wishlist: existing, product: buyerProduct(product), variant: buyerVariant(variant) },
          };
        }
        throw err;
      }

      await this.databaseService.repositories.productModel.findByIdAndUpdate(
        productId,
        {
          $inc: { wishlistCount: 1 },
          lastWishlistedAt: new Date(),
        },
      );

      // 3. fetch product + variant
      const product =
        await this.databaseService.repositories.productModel.findById(
          productId,
        );
      const variant =
        await this.databaseService.repositories.productVariantModel.findById(
          productVariantId,
        );

      // 4. final response
      return {
        message: 'Product added to wishlist successfully',
        data: {
          wishlist: newItem,
          product: buyerProduct(product),
          variant: buyerVariant(variant),
        },
      };
    } catch (error: any) {
      throw new BadRequestException(
        error.message || 'Failed to add to wishlist',
      );
    }
  }

  async getWishlist(userId: string, storeId: string) {
    try {
      // 1️⃣ User wishlist lao (is store ke liye)
      const wishlist = await this.databaseService.repositories.wishListModel
        .find({
          userId: userId,
          storeId,
        })
        .sort({ createdAt: -1 });

      // Final grouped array
      const groupedWishlist: any[] = [];

      // 2️⃣ Loop chalao
      for (const item of wishlist) {
        // Product find karo
        const product =
          await this.databaseService.repositories.productModel.findById(
            item.productId,
          );

        // Variant find karo
        const variant =
          await this.databaseService.repositories.productVariantModel.findById(
            item.productVariantId,
          );

        // Missing, deleted, archived or draft products are hidden from the buyer (kept, so they return when the product is active again)
        if (!product || (product as any).isDelete === true || (product as any).status !== 'active') {
          continue;
        }

        // 3️⃣ Check karo product pehle se groupedWishlist me hai ya nahi
        const existingProduct = groupedWishlist.find(
          (data) => data.product._id.toString() === product._id.toString(),
        );

        // 4️⃣ Agar product already mojood hai
        if (existingProduct) {
          // Variant push karo
          if (variant) {
            existingProduct.variants.push(buyerVariant(variant));
          }
        } else {
          // 5️⃣ Naya product add karo
          groupedWishlist.push({
            product: buyerProduct(product),
            variants: variant ? [buyerVariant(variant)] : [],
          });
        }
      }

      return {
        message: 'Wishlist fetched successfully',
        data: groupedWishlist,
      };
    } catch (error: any) {
      throw new BadRequestException(
        error.message || 'Failed to fetch wishlist',
      );
    }
  }

  async getWishlistItem(userId: string, storeId: string, query: any) {
    try {
      const { productId, productVariantId } = query;

      // 1. wishlist document find
      const wishlistItem =
        await this.databaseService.repositories.wishListModel.findOne({
          userId,
          storeId,
          productId,
          productVariantId,
        });

      if (!wishlistItem) {
        return {
          message: 'Wishlist item not found',
          data: null,
        };
      }

      // 2. product fetch
      const product =
        await this.databaseService.repositories.productModel.findById(
          productId,
        );

      // 3. variant fetch
      const variant =
        await this.databaseService.repositories.productVariantModel.findById(
          productVariantId,
        );

      return {
        message: 'Wishlist item fetched successfully',
        data: {
          wishlist: wishlistItem,
          product: buyerProduct(product),
          variant: buyerVariant(variant),
        },
      };
    } catch (error: any) {
      throw new BadRequestException(
        error.message || 'Failed to fetch wishlist item',
      );
    }
  }

  async removeFromWishlist(userId: string, storeId: string, wishlistId: string) {
    try {
      // 1. find wishlist item
      const wishlistItem =
        await this.databaseService.repositories.wishListModel.findById(
          wishlistId,
        );

      if (!wishlistItem) {
        throw new BadRequestException('Wishlist item not found');
      }
      if (wishlistItem.userId !== userId || wishlistItem.storeId !== storeId) {
        throw new ForbiddenException('Access denied');
      }

      // 2. delete wishlist item
      await this.databaseService.repositories.wishListModel.findByIdAndDelete(
        wishlistId,
      );

      // 3. decrease wishlist count in product
      await this.databaseService.repositories.productModel.findByIdAndUpdate(
        wishlistItem.productId,
        {
          $inc: { wishlistCount: -1 },
        },
      );

      return {
        message: 'Product removed from wishlist successfully',
        data: {
          removedWishlistId: wishlistId,
          productId: wishlistItem.productId,
        },
      };
    } catch (error: any) {
      throw new BadRequestException(
        error.message || 'Failed to remove from wishlist',
      );
    }
  }

  async clearWishlist(userId: string, storeId: string) {
    try {
      const wishlistModel = this.databaseService.repositories.wishListModel;

      // 🔍 check if user has any wishlist items (in this store)
      const wishlistItems = await wishlistModel.find({ userId, storeId });

      if (!wishlistItems.length) {
        throw new BadRequestException('Wishlist is already empty');
      }

      // 🗑️ delete all wishlist items of this user (in this store)
      await wishlistModel.deleteMany({ userId, storeId });

      // 📉 update wishlist count in all related products
      const productModel = this.databaseService.repositories.productModel;

      for (const item of wishlistItems) {
        await productModel.findByIdAndUpdate(item.productId, {
          $inc: { wishlistCount: -1 },
        });
      }

      return {
        message: 'Wishlist cleared successfully',
        data: {
          deletedCount: wishlistItems.length,
        },
      };
    } catch (error: any) {
      throw new BadRequestException(
        error.message || 'Failed to clear wishlist',
      );
    }
  }
}
