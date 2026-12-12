/* eslint-disable prettier/prettier */

/** One section as the pages API stores it (`type` + `settings` + `blocks`). */
export interface DemoSection { type: string; settings: Record<string, unknown>; blocks: { type: string; settings: Record<string, unknown> }[] }

export interface DemoStoreContent {
  key: string;
  name: string;
  description: string;
  store: {
    name: string; slug: string; tagline: string; description: string; currency: string; country: string; timezone: string;
    contactEmail: string; contactPhone: string; logo: string; productTypes: string[];
  };
  theme: { themeDefinitionId: string; theme: Record<string, unknown>; header: Record<string, unknown>; footer: Record<string, unknown> };
  home: DemoSection[];
  pages: { slug: string; title: string; seoTitle?: string; seoDescription?: string; sections: DemoSection[] }[];
  blog: { title: string; posts: { slug: string; title: string; excerpt: string; coverImage: string; authorName: string; tags: string[]; content: { type: string; settings: Record<string, unknown> }[] }[] };
  services: { name: string; description: string; minutes: number; price: number; buffer?: number; image: string; minNoticeHours?: number }[];
  hours: { days: number[]; start: string; end: string };
  packages: { service: string; name: string; sessions: number; price: number; validityDays: number }[];
  providers: { name: string; image: string; services: string[] }[];
  bookingSettings: Record<string, unknown>;
  reviews: { service: string; provider: string; customer: string; rating: number; comment: string; daysAgo: number }[];
  products: { name: string; description: string; price: number; stock: number; sku: string; image: string }[];
  membership: { name: string; description: string; type: string; amount: number; interval: string; benefits: string[]; tier: number } | null;
}

/** `img(file)` turns a file name into the https address of a photo in the web app's `/demo/<kind>/` folder. */
export type DemoStoreDefinition = (img: (file: string) => string) => DemoStoreContent;
