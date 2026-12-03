/* eslint-disable prettier/prettier */
/**
 * Bulk export queries (Shopify `bulkOperationRunQuery`). Nested connections have no `first:`; each record arrives
 * with its children attached by `assembleBulkLines` as `<Type>s` arrays (ProductVariants, MediaImages, Collections,
 * LineItems, …). `since` narrows an export to records changed after a date (the catch-up sync).
 */
const updatedSince = (since?: Date | null) => (since ? `(query: "updated_at:>'${since.toISOString()}'")` : '');

export const productsBulkQuery = (since?: Date | null) => `{
  products${updatedSince(since)} {
    edges { node {
      id handle title descriptionHtml vendor productType status tags createdAt
      seo { title description }
      category { name }
      media { edges { node { ... on MediaImage { id image { url altText } } } } }
      variants { edges { node {
        id title sku barcode price compareAtPrice inventoryQuantity inventoryPolicy taxable position
        selectedOptions { name value }
        image { url }
        inventoryItem { measurement { weight { unit value } } }
      } } }
    } }
  }
}`;

export const collectionsBulkQuery = () => `{
  collections {
    edges { node {
      id handle title descriptionHtml sortOrder
      image { url altText }
      seo { title description }
      ruleSet { appliedDisjunctively }
      products { edges { node { id } } }
    } }
  }
}`;

export const customersBulkQuery = (since?: Date | null) => `{
  customers${updatedSince(since)} {
    edges { node {
      id firstName lastName note tags createdAt locale
      defaultEmailAddress { emailAddress marketingState }
      defaultPhoneNumber { phoneNumber marketingState }
      defaultAddress { id }
      addressesV2 { edges { node { id firstName lastName company address1 address2 city province provinceCode country countryCodeV2 zip phone } } }
      numberOfOrders
      amountSpent { amount currencyCode }
    } }
  }
}`;

export const ordersBulkQuery = (since?: Date | null) => `{
  orders${updatedSince(since)} {
    edges { node {
      id name createdAt processedAt cancelledAt cancelReason closedAt test
      email phone note tags
      currencyCode presentmentCurrencyCode
      displayFinancialStatus displayFulfillmentStatus
      customer { id }
      subtotalPriceSet { shopMoney { amount } }
      totalPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
      totalShippingPriceSet { shopMoney { amount } }
      totalDiscountsSet { shopMoney { amount } }
      totalRefundedSet { shopMoney { amount } }
      discountCodes
      paymentGatewayNames
      shippingAddress { firstName lastName company address1 address2 city province provinceCode country countryCodeV2 zip phone }
      billingAddress { firstName lastName company address1 address2 city province provinceCode country countryCodeV2 zip phone }
      lineItems { edges { node {
        id name title variantTitle sku quantity
        product { id handle }
        variant { id }
        originalUnitPriceSet { shopMoney { amount } }
        discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } }
        totalDiscountSet { shopMoney { amount } }
        image { url }
      } } }
    } }
  }
}`;

export const pagesBulkQuery = () => `{
  pages { edges { node { id handle title body isPublished publishedAt createdAt } } }
}`;

export const blogsBulkQuery = () => `{
  blogs { edges { node {
    id handle title
    articles { edges { node { id handle title body summary tags isPublished publishedAt createdAt image { url altText } author { name } } } }
  } } }
}`;

export const discountsBulkQuery = () => `{
  codeDiscountNodes { edges { node { id codeDiscount {
    __typename
    ... on DiscountCodeBasic {
      title status startsAt endsAt usageLimit appliesOncePerCustomer asyncUsageCount
      codes(first: 50) { nodes { code } }
      customerGets { value { __typename ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount } appliesOnEachItem } } items { __typename ... on AllDiscountItems { allItems } } }
      minimumRequirement { __typename ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } } ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity } }
    }
    ... on DiscountCodeFreeShipping {
      title status startsAt endsAt usageLimit appliesOncePerCustomer asyncUsageCount
      codes(first: 50) { nodes { code } }
      minimumRequirement { __typename ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } } ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity } }
    }
  } } } }
}`;

export const giftCardsBulkQuery = () => `{
  giftCards { edges { node {
    id lastCharacters enabled expiresOn createdAt note
    initialValue { amount currencyCode }
    balance { amount currencyCode }
    customer { defaultEmailAddress { emailAddress } }
  } } }
}`;
