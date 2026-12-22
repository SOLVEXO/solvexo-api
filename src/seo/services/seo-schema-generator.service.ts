/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';

const PLATFORM_ORIGIN = 'https://solvexo.store';

/**
 * Pure, stateless JSON-LD builder — no DB access, no caching, just data-in/
 * data-out. Used by `SeoResolutionService` (meta-delivery pipeline) AND
 * directly by the seller schema-preview endpoint (Phase 7), so it's kept as
 * its own injectable rather than folded into `SeoResolutionService` — two
 * different callers need it, one of which (preview) doesn't want the
 * resolution/caching machinery at all.
 */
@Injectable()
export class SeoSchemaGeneratorService {
  buildProductSchema(input: {
    productId: string;
    name: string;
    description: string;
    images: string[];
    slug: string;
    price?: number | null;
    currency?: string;
    availability?: 'InStock' | 'OutOfStock';
    storeName?: string;
    averageRating?: number;
    ratingCount?: number;
    url?: string;
  }): Record<string, any> {
    const productUrl = input.url ?? `${PLATFORM_ORIGIN}/product/${input.slug}`;
    const schema: Record<string, any> = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      '@id': productUrl,
      name: input.name,
      description: input.description,
      image: input.images,
    };
    if (input.price != null) {
      schema.offers = {
        '@type': 'Offer',
        price: input.price,
        priceCurrency: input.currency || 'PKR',
        availability: `https://schema.org/${input.availability ?? 'InStock'}`,
        url: productUrl,
      };
    }
    if (input.storeName) {
      schema.brand = { '@type': 'Brand', name: input.storeName };
    }
    if (input.ratingCount && input.ratingCount > 0) {
      schema.aggregateRating = {
        '@type': 'AggregateRating',
        ratingValue: input.averageRating ?? 0,
        reviewCount: input.ratingCount,
      };
    }
    return schema;
  }

  buildStoreSchema(input: { storeId: string; name: string; slug: string; description?: string | null; logo?: string | null; url?: string }): Record<string, any> {
    const storeUrl = input.url ?? `${PLATFORM_ORIGIN}/${input.slug}`;
    return {
      '@context': 'https://schema.org',
      '@type': 'Store',
      '@id': storeUrl,
      name: input.name,
      description: input.description ?? undefined,
      logo: input.logo ?? undefined,
      url: storeUrl,
    };
  }

  buildOrganizationSchema(overrides?: Record<string, any> | null): Record<string, any> {
    return overrides ?? {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Solvexo',
      url: PLATFORM_ORIGIN,
    };
  }

  buildWebsiteSchema(overrides?: Record<string, any> | null): Record<string, any> {
    return overrides ?? {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'Solvexo',
      url: PLATFORM_ORIGIN,
    };
  }

  buildSearchActionSchema(overrides?: Record<string, any> | null): Record<string, any> {
    return overrides ?? {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      url: PLATFORM_ORIGIN,
      potentialAction: {
        '@type': 'SearchAction',
        target: `${PLATFORM_ORIGIN}/marketplace?search={search_term_string}`,
        'query-input': 'required name=search_term_string',
      },
    };
  }

  /** A plain page of a store (About, Contact, Privacy...), or a listing page (CollectionPage) with its own name and text. */
  buildWebPageSchema(input: { type?: 'WebPage' | 'CollectionPage' | 'AboutPage' | 'ContactPage' | 'Blog'; name: string; description?: string | null; url: string; storeName?: string | null }): Record<string, any> {
    return {
      '@context': 'https://schema.org',
      '@type': input.type ?? 'WebPage',
      name: input.name,
      description: input.description || undefined,
      url: input.url,
      isPartOf: input.storeName ? { '@type': 'WebSite', name: input.storeName } : undefined,
    };
  }

  buildArticleSchema(input: { headline: string; description?: string | null; url: string; image?: string | null; datePublished?: string | null; author?: string | null; storeName?: string | null }): Record<string, any> {
    return {
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: input.headline.slice(0, 110),
      description: input.description || undefined,
      mainEntityOfPage: input.url,
      image: input.image || undefined,
      datePublished: input.datePublished || undefined,
      author: input.author ? { '@type': 'Person', name: input.author } : undefined,
      publisher: input.storeName ? { '@type': 'Organization', name: input.storeName } : undefined,
    };
  }

  buildFaqPageSchema(entries: Array<{ question: string; answer: string }>): Record<string, any> {
    return {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: entries.map((e) => ({ '@type': 'Question', name: e.question, acceptedAnswer: { '@type': 'Answer', text: e.answer } })),
    };
  }

  buildBreadcrumbSchema(items: Array<{ name: string; url: string }>): Record<string, any> {
    return {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: items.map((item, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        name: item.name,
        item: item.url,
      })),
    };
  }
}
