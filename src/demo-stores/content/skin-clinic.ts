/* eslint-disable prettier/prettier */
import type { DemoStoreDefinition } from '../demo-store.types';

/**
 * "Noor Skin & Aesthetics": a complete skin & aesthetic clinic on the Service theme, for showing what a clinic can
 * build with Solvexo (treatments with online booking, doctors, packages, before/after, journal, a small shop and a
 * members' club). Every photo is an AI-generated sample served from the web app's own `/demo/skin-clinic/` folder;
 * every person, price and review is invented. Prices are PKR.
 */
const SLIDE = (key: string, settings: Record<string, unknown>) => ({ kind: key, ...settings });

const section = (key: string, settings: Record<string, unknown>, blocks: Record<string, unknown>[] = []) => ({
  type: 'theme_section' as const,
  settings: { sectionKey: key, ...settings },
  blocks: blocks.map(({ kind, ...rest }) => ({ type: 'theme_block', settings: { blockKey: `${key}.${String(kind)}`, ...rest } })),
});
const shared = (type: string, settings: Record<string, unknown>, blocks: { type: string; settings: Record<string, unknown> }[] = []) => ({ type, settings, blocks });

const BOOK = { linkType: 'bookings' };
const page = (pageSlug: string) => ({ linkType: 'page', pageSlug });

export const skinClinic: DemoStoreDefinition = (img) => {
  const cta = (heading = 'Ready for skin you love?', text = 'Start with a 30-minute consultation and skin analysis. Book online in a minute, or message us on WhatsApp.') =>
    section('svc.cta_band', { heading, text, tone: 'dark', buttonLabel: 'Book a consultation', buttonLink: BOOK, secondLabel: 'See treatments', secondLink: page('treatments') });

  const services = (columns: 2 | 3 = 3) => section('svc.services', { heading: 'Treatments', intro: 'Doctor-led treatments with medical-grade devices, clear prices and no pressure to buy more than you need.', columns }, [
    SLIDE('service', { icon: 'droplets', imageUrl: img('hydrafacial.jpg'), title: 'HydraFacial', text: 'Deep cleanse, gentle exfoliation and a serum infusion in one 60-minute visit. No downtime, visible glow the same day.', price: 'Rs 12,000', duration: '60 min', buttonLabel: 'Book now', link: BOOK }),
    SLIDE('service', { icon: 'sparkles', imageUrl: img('laser.jpg'), title: 'Laser hair removal', text: 'Diode laser safe for all skin tones. Most areas need 6 to 8 sessions, 4 to 6 weeks apart.', price: 'From Rs 6,000 / session', duration: '30 to 60 min', buttonLabel: 'Book now', link: BOOK }),
    SLIDE('service', { icon: 'heart', imageUrl: img('injectables.jpg'), title: 'Botox & fillers', text: 'Subtle, natural-looking results placed by a physician. Frown lines, crow\'s feet, lips and cheeks.', price: 'From Rs 25,000', duration: '30 min', buttonLabel: 'Book now', link: BOOK }),
    SLIDE('service', { icon: 'leaf', imageUrl: img('peel.jpg'), title: 'Chemical peel', text: 'Medical peels for acne, marks and uneven tone. Strength chosen for your skin at the consultation.', price: 'Rs 9,000', duration: '45 min', buttonLabel: 'Book now', link: BOOK }),
    SLIDE('service', { icon: 'star', imageUrl: img('microneedling.jpg'), title: 'Microneedling', text: 'Collagen induction for scars, pores and fine lines. Numbing cream included; mild redness for a day.', price: 'Rs 15,000', duration: '60 min', buttonLabel: 'Book now', link: BOOK }),
    SLIDE('service', { icon: 'stethoscope', imageUrl: img('treatment-room.jpg'), title: 'PRP hair restoration', text: 'Your own platelet-rich plasma, injected into thinning areas to wake up follicles. A course of 3 to 4.', price: 'Rs 18,000', duration: '60 min', buttonLabel: 'Book now', link: BOOK }),
  ]);

  const beforeAfter = section('svc.before_after', { heading: 'Real results, no filters', intro: 'Drag the handle. Photos are taken in the same light, from the same angle, by our team.' }, [
    SLIDE('pair', { beforeUrl: img('before.jpg'), afterUrl: img('after.jpg'), beforeLabel: 'Week 0', afterLabel: 'Week 12', caption: 'Acne and marks: 3 medical peels, 1 microneedling session and a home routine.' }),
  ]);

  const team = shared('team_grid', { heading: 'Meet your doctors', subheading: 'Every treatment is planned by a doctor and done by the same hands each visit.' }, [
    { type: 'team_member', settings: { name: 'Dr Ayesha Khan', role: 'Consultant Dermatologist, Medical Director', bio: 'FCPS Dermatology. 14 years treating acne, pigmentation and hair loss. Plans every new patient\'s first course herself.', imageUrl: img('dr-ayesha.jpg') } },
    { type: 'team_member', settings: { name: 'Dr Bilal Ahmed', role: 'Aesthetic Physician', bio: 'Injectables and facial balancing. Trained in London; known for the "did you do something?" result nobody can name.', imageUrl: img('dr-bilal.jpg') } },
    { type: 'team_member', settings: { name: 'Dr Hira Siddiqui', role: 'Laser & Skin Specialist', bio: 'Laser hair removal, HydraFacial and microneedling. Leads our device safety and aftercare protocols.', imageUrl: img('dr-hira.jpg') } },
  ]);

  const testimonials = shared('testimonials', { heading: 'What patients say', layout: 'grid', columns: 3 }, [
    { type: 'testimonial', settings: { quote: 'I had tried everything for my acne. Three peels and the home routine they gave me and my skin is finally calm. They never pushed anything extra.', authorName: 'Mahnoor A.', authorRole: 'Acne reset package' } },
    { type: 'testimonial', settings: { quote: 'Booked online at 11pm, got a slot two days later. The laser is genuinely painless on their machine and the reminders are a nice touch.', authorName: 'Sana R.', authorRole: 'Laser hair removal' } },
    { type: 'testimonial', settings: { quote: 'Dr Bilal listened first and then suggested less than I asked for. The result looks like me on a good day. Exactly what I wanted.', authorName: 'Omar F.', authorRole: 'Botox' } },
  ]);

  const faq = shared('faq', { heading: 'Common questions', source: 'blocks' }, [
    { type: 'faq_item', settings: { question: 'Do I need a consultation before a treatment?', answer: 'For HydraFacial and laser you can book the treatment directly. For peels, microneedling, injectables and PRP we start with a 30-minute consultation and skin analysis so the doctor can choose the right strength and plan.' } },
    { type: 'faq_item', settings: { question: 'How do I pay?', answer: 'You pay at the clinic after your appointment: cash, card, JazzCash or Easypaisa. Packages are paid once, at the first session, and your remaining sessions are tracked in your account.' } },
    { type: 'faq_item', settings: { question: 'Can I cancel or move an appointment?', answer: 'Yes, free of charge up to 24 hours before. Use the link in your confirmation email or message us. Late cancellations may lose the slot deposit on injectables.' } },
    { type: 'faq_item', settings: { question: 'Is laser safe for darker skin?', answer: 'Yes. Our diode laser has settings for every skin tone, and we always do a test patch at the first visit.' } },
    { type: 'faq_item', settings: { question: 'Where are you and is there parking?', answer: 'Phase 5, DHA, Lahore, a minute from the main boulevard. Free parking in front of the clinic and a dedicated lift to the first floor.' } },
  ]);

  const showroom = section('svc.showroom', {
    heading: 'Visit the clinic',
    address: 'Noor Skin & Aesthetics\n14-C, Lane 5, Phase 5\nDHA, Lahore',
    hours: 'Monday to Saturday: 10:00 to 19:00\nSunday: closed',
    phone: '+92 42 000 0000',
    email: 'hello@noorskin.demo',
    note: 'Free parking. Wheelchair access by lift.',
  });

  const home = [
    section('svc.hero', { heading: 'Welcome', proof: 'Rated 4.9 by 1,200+ patients', badge: 'Doctor-led · DHA Lahore', showBooking: true, bookingTitle: 'Book a consultation', autoplay: true }, [
      SLIDE('slide', { imageUrl: img('hero.jpg'), imageAlt: 'A calm treatment room with soft natural light', eyebrow: 'Skin & aesthetic clinic', heading: 'Skin, treated with science. Beauty, kept natural.', text: 'Dermatologist-led treatments for acne, pigmentation, ageing and hair loss, in a calm clinic in DHA Lahore.', buttonLabel: 'Book a consultation', link: BOOK, secondLabel: 'See treatments', secondLink: page('treatments') }),
      SLIDE('slide', { imageUrl: img('reception.jpg'), imageAlt: 'The clinic reception', eyebrow: 'New patients', heading: 'Your first visit starts with a 30-minute skin analysis', text: 'A doctor looks at your skin under magnification, explains what is going on and writes a plan with clear prices. No obligation.', buttonLabel: 'Book a consultation', link: BOOK, secondLabel: 'Meet the doctors', secondLink: page('about') }),
    ]),
    section('svc.feature_strip', {}, [
      SLIDE('item', { icon: 'shield', title: 'Doctor-led', text: 'Every plan written by a dermatologist' }),
      SLIDE('item', { icon: 'award', title: 'Medical-grade devices', text: 'FDA-cleared laser, HydraFacial and microneedling' }),
      SLIDE('item', { icon: 'card', title: 'Clear prices', text: 'Published online, no surprises at the desk' }),
      SLIDE('item', { icon: 'clock', title: 'Same-week slots', text: 'Book online, move or cancel in one tap' }),
    ]),
    services(3),
    beforeAfter,
    section('svc.process', { heading: 'How your treatment works', intro: 'The same four steps for every patient, whether it is one HydraFacial or a six-month plan.', layout: 'horizontal' }, [
      SLIDE('step', { title: 'Consultation & skin analysis', text: 'Thirty minutes with a doctor: history, photos under magnification and your goals.' }),
      SLIDE('step', { title: 'A written plan', text: 'What we recommend, what it costs and what to expect, in writing, before anything starts.' }),
      SLIDE('step', { title: 'Treatment', text: 'Done by the same doctor or specialist every visit, with numbing and aftercare included.' }),
      SLIDE('step', { title: 'Follow-up & home care', text: 'A check-in after each session and a simple home routine that keeps the result.' }),
    ]),
    section('svc.spec_highlights', { heading: 'A clinic you can trust', intro: 'Numbers from our own records, updated every quarter.' }, [
      SLIDE('spec', { value: '12,000+', title: 'Treatments done', text: 'Since 2019' }),
      SLIDE('spec', { value: '4.9', title: 'Average rating', text: 'From 1,200+ reviews' }),
      SLIDE('spec', { value: '3', title: 'Doctors', text: 'Dermatology and aesthetics' }),
      SLIDE('spec', { value: '98%', title: 'Would recommend', text: 'Post-visit survey' }),
    ]),
    team,
    testimonials,
    section('svc.pricing', { heading: 'Packages that save', intro: 'Courses are cheaper than single sessions and your remaining sessions are tracked in your account.', note: 'Prices include consumables and aftercare products used in the clinic.' }, [
      SLIDE('plan', { name: 'Glow course', text: '3 HydraFacials', price: 'Rs 30,000', period: 'for 3 sessions', features: 'Three 60-minute HydraFacials\nValid for 120 days\nSave Rs 6,000 against single visits\nFree skin analysis', buttonLabel: 'Book the Glow course', link: BOOK }),
      SLIDE('plan', { name: 'Laser course', text: '6 sessions, one area', price: 'Rs 30,000', period: 'for 6 sessions', features: 'Six laser hair removal sessions\nAny one area (underarms, upper lip, bikini line)\nValid for 12 months\nTest patch and aftercare gel included', buttonLabel: 'Book the Laser course', link: BOOK, highlighted: true, badge: 'Most booked' }),
      SLIDE('plan', { name: 'Acne reset', text: 'Consultation, 3 peels, home kit', price: 'Rs 38,000', period: 'for the course', features: 'Doctor consultation and skin analysis\nThree medical peels, 3 weeks apart\nCleanser, sunscreen and night serum\nWhatsApp follow-up for 12 weeks', buttonLabel: 'Start the Acne reset', link: BOOK }),
    ]),
    section('svc.image_grid', { heading: 'Inside the clinic', columns: 4 }, [
      SLIDE('photo', { imageUrl: img('reception.jpg'), caption: 'Reception' }),
      SLIDE('photo', { imageUrl: img('treatment-room.jpg'), caption: 'Treatment room 2' }),
      SLIDE('photo', { imageUrl: img('hydrafacial.jpg'), caption: 'HydraFacial suite' }),
      SLIDE('photo', { imageUrl: img('laser.jpg'), caption: 'Laser room' }),
    ]),
    shared('blog_posts', { heading: 'From the journal', limit: 3 }),
    faq,
    showroom,
    cta(),
  ];

  const pages = [
    {
      slug: 'treatments', title: 'Treatments', seoTitle: 'Treatments and prices', seoDescription: 'HydraFacial, laser hair removal, peels, microneedling, injectables and PRP at Noor Skin & Aesthetics, DHA Lahore. Book online.',
      sections: [
        section('svc.hero', { heading: 'Treatments', badge: 'Prices include aftercare' }, [
          SLIDE('slide', { imageUrl: img('hydrafacial.jpg'), imageAlt: 'A HydraFacial treatment', eyebrow: 'Treatments', heading: 'Every treatment, with its price and what to expect', text: 'Book HydraFacial and laser directly. Peels, microneedling, injectables and PRP start with a consultation so the doctor can plan the right strength.', buttonLabel: 'Book a consultation', link: BOOK, secondLabel: 'Packages', secondLink: page('pricing') }),
        ]),
        services(3),
        shared('booking', { heading: 'Book online', intro: 'Pick a treatment, a doctor and a time. You pay at the clinic.', layout: 'grid', showPrice: true, showDuration: true, buttonLabel: 'Book' }),
        faq,
        cta(),
      ],
    },
    {
      slug: 'before-after', title: 'Before & after', seoTitle: 'Before and after results', seoDescription: 'Real patient results from Noor Skin & Aesthetics. Same light, same angle, no filters.',
      sections: [
        section('svc.hero', { heading: 'Before and after' }, [
          SLIDE('slide', { imageUrl: img('peel.jpg'), imageAlt: 'A chemical peel being applied', eyebrow: 'Results', heading: 'Same light. Same angle. No filters.', text: 'Our team takes every photo under the same lamp, from the same three angles, so you can judge the change honestly.', buttonLabel: 'Book a consultation', link: BOOK }),
        ]),
        beforeAfter,
        testimonials,
        cta('Want results like these?', 'Every plan starts with a consultation and photos, so you can see your own progress week by week.'),
      ],
    },
    {
      slug: 'pricing', title: 'Pricing', seoTitle: 'Prices and packages', seoDescription: 'Transparent prices for every treatment at Noor Skin & Aesthetics, plus courses that save.',
      sections: [
        section('svc.hero', { heading: 'Pricing' }, [
          SLIDE('slide', { imageUrl: img('treatment-room.jpg'), imageAlt: 'A treatment room', eyebrow: 'Pricing', heading: 'Published prices. No surprises at the desk.', text: 'Every price below includes numbing, consumables and the aftercare products we use in the clinic. Courses are cheaper than single sessions.', buttonLabel: 'Book a consultation', link: BOOK }),
        ]),
        section('svc.comparison_table', { heading: 'Treatment prices', rows: ['Treatment | Single session | Course', 'Skin consultation & analysis | Rs 3,000 | Free with any course', 'HydraFacial | Rs 12,000 | Rs 30,000 for 3', 'Laser hair removal (one area) | Rs 6,000 | Rs 30,000 for 6', 'Chemical peel | Rs 9,000 | Rs 24,000 for 3', 'Microneedling | Rs 15,000 | Rs 40,000 for 3', 'Botox (per area) | Rs 25,000 | -', 'PRP hair restoration | Rs 18,000 | Rs 50,000 for 3'].join('\n'), note: 'Prices in Pakistani rupees. Pay at the clinic by cash, card, JazzCash or Easypaisa.' }),
        section('svc.pricing', { heading: 'Courses that save', intro: 'Paid once at the first session. Remaining sessions are tracked in your account and never expire early without a reminder.' }, [
          SLIDE('plan', { name: 'Glow course', text: '3 HydraFacials', price: 'Rs 30,000', period: 'for 3 sessions', features: 'Three 60-minute HydraFacials\nValid for 120 days\nSave Rs 6,000\nFree skin analysis', buttonLabel: 'Book now', link: BOOK }),
          SLIDE('plan', { name: 'Laser course', text: '6 sessions, one area', price: 'Rs 30,000', period: 'for 6 sessions', features: 'Six sessions, any one area\nValid for 12 months\nTest patch included\nAftercare gel included', buttonLabel: 'Book now', link: BOOK, highlighted: true, badge: 'Most booked' }),
          SLIDE('plan', { name: 'Acne reset', text: 'Consultation, 3 peels, home kit', price: 'Rs 38,000', period: 'for the course', features: 'Consultation and skin analysis\nThree medical peels\nCleanser, sunscreen and night serum\n12 weeks of WhatsApp follow-up', buttonLabel: 'Start now', link: BOOK }),
        ]),
        shared('faq', { heading: 'Paying and packages', source: 'blocks' }, [
          { type: 'faq_item', settings: { question: 'Do I pay online when I book?', answer: 'No. You pay at the clinic after your appointment. Injectables ask for a small deposit at booking to hold the doctor\'s time.' } },
          { type: 'faq_item', settings: { question: 'Can I share a course with someone?', answer: 'Courses are personal: the doctor plans the strength and interval for one person\'s skin.' } },
          { type: 'faq_item', settings: { question: 'What does the Glow Club membership include?', answer: '10% off every treatment and product, one free skin analysis a quarter and priority slots. Rs 4,500 a month, cancel any time from your account.' } },
        ]),
        cta(),
      ],
    },
    {
      slug: 'about', title: 'About', seoTitle: 'About the clinic', seoDescription: 'Noor Skin & Aesthetics is a dermatologist-led clinic in DHA Lahore, open since 2019.',
      sections: [
        shared('image_with_text', { heading: 'Our story' }, [
          { type: 'image_text_pair', settings: { imageUrl: img('reception.jpg'), heading: 'A clinic built around honest advice', body: 'Noor opened in 2019 with one room, one laser and a simple rule: the doctor who examines you is the doctor who treats you, and nobody is sold a treatment they do not need. Today we have three doctors, four treatment rooms and 1,200 reviews that mostly say the same thing: they listened first.', ctaText: 'Book a consultation', ctaLink: BOOK, imagePosition: 'left' } },
        ]),
        team,
        section('svc.spec_highlights', { heading: 'By the numbers' }, [
          SLIDE('spec', { value: '2019', title: 'Open since' }),
          SLIDE('spec', { value: '12,000+', title: 'Treatments done' }),
          SLIDE('spec', { value: '4', title: 'Treatment rooms' }),
          SLIDE('spec', { value: '4.9', title: 'Average rating' }),
        ]),
        showroom,
        cta(),
      ],
    },
    {
      slug: 'contact', title: 'Contact', seoTitle: 'Contact and directions', seoDescription: 'Find Noor Skin & Aesthetics in DHA Phase 5, Lahore. Opening hours, phone, email and a message form.',
      sections: [
        showroom,
        shared('contact_form', { heading: 'Send us a message', intro: 'A doctor replies within one working day. For an appointment, booking online is faster.', buttonLabel: 'Send', successMessage: 'Thank you. We reply within one working day.', showPhone: true }),
        cta('Prefer to just book?', 'Pick a treatment and a time; you can add a note for the doctor on the booking form.'),
      ],
    },
  ];

  return {
    key: 'skin-clinic',
    name: 'Skin & aesthetic clinic',
    description: 'A doctor-led skin clinic: treatments with online booking, three doctors, packages, before/after, a journal, a small shop and a members\' club. Service theme, "Aesthetic clinic" style.',
    store: {
      name: 'Noor Skin & Aesthetics',
      slug: 'noor-skin-aesthetics',
      tagline: 'Skin, treated with science. Beauty, kept natural.',
      description: 'A dermatologist-led skin and aesthetic clinic in DHA Lahore: HydraFacial, laser hair removal, medical peels, microneedling, injectables and PRP, with clear prices and online booking.',
      currency: 'PKR',
      country: 'PK',
      timezone: 'Asia/Karachi',
      contactEmail: 'hello@noorskin.demo',
      contactPhone: '+92 42 000 0000',
      logo: img('logo.svg'),
      productTypes: ['services_bookings', 'physical_products'],
    },
    theme: {
      themeDefinitionId: 'theme-08-service',
      theme: {
        bgColor: '#FBF7F2', textColor: '#2B2320', primaryColor: '#9C6B4F', accentColor: '#9C6B4F', mutedColor: null, borderColor: '#E8DDD3', saleColor: '#B4453A', starColor: '#C9A24D', successColor: null, headingColor: '#2B2320',
        font: 'DM Sans', headingFont: 'Cormorant Garamond', headingWeight: 'medium', headingCase: 'none', headingTracking: 'tight', headingScale: 'large',
        buttonStyle: 'solid', buttonRadius: 'full', buttonCase: 'normal', inputRadius: 'medium', sectionRadius: 'large', imageRadius: 'large', productCardRadius: 'large',
        cardStyle: 'flat', cardHover: 'lift', cardTag: 'hide', productImageRatio: 'square', sectionSpacing: 'comfortable', containerWidth: 'standard',
        themeSettings: { svcShape: 'rounded', svcCardStyle: 'flat', svcDarkColor: '#2B2320', svcHighlight: '#E9D5C3', svcHeader: 'standard', svcTopBar: 'hide', svcBookButton: 'show', svcBookPosition: 'right', svcFooterCta: 'Ready for skin you love?', svcFooterTone: 'dark', svcMegaStyle: 'columns' },
      },
      header: {
        logoSource: 'store', sticky: true, showSearch: false, showWishlist: false, showAccount: true, showCart: true, showShopMenu: false, includePagesInNav: false, showDefaultBlogLink: false, navAlignment: 'left',
        blocks: [
          { type: 'nav_link', settings: { label: 'Treatments', ...page('treatments') } },
          { type: 'nav_link', settings: { label: 'Before & after', ...page('before-after') } },
          { type: 'nav_link', settings: { label: 'Pricing', ...page('pricing') } },
          { type: 'nav_link', settings: { label: 'Doctors', ...page('about') } },
          { type: 'nav_link', settings: { label: 'Shop', linkType: 'search' } },
          { type: 'nav_link', settings: { label: 'Journal', linkType: 'blog' } },
          { type: 'nav_link', settings: { label: 'Contact', ...page('contact') } },
        ],
      },
      footer: {
        showNewsletter: true, newsletterHeading: 'Skin tips, once a month', newsletterText: 'Seasonal advice from our doctors. No offers, no spam.', showDefaultColumns: false,
        blocks: [
          { type: 'footer_column', settings: { heading: 'Treatments', links: [
            { label: 'HydraFacial', linkType: 'bookings' }, { label: 'Laser hair removal', linkType: 'bookings' }, { label: 'Peels & microneedling', linkType: 'bookings' }, { label: 'Botox & fillers', linkType: 'bookings' }, { label: 'PRP hair restoration', linkType: 'bookings' },
          ] } },
          { type: 'footer_column', settings: { heading: 'Clinic', links: [
            { label: 'Doctors', ...page('about') }, { label: 'Before & after', ...page('before-after') }, { label: 'Pricing', ...page('pricing') }, { label: 'Journal', linkType: 'blog' }, { label: 'Contact', ...page('contact') },
          ] } },
          { type: 'social_link', settings: { platform: 'instagram', url: '' } },
          { type: 'social_link', settings: { platform: 'facebook', url: '' } },
          { type: 'social_link', settings: { platform: 'whatsapp', url: '' } },
          { type: 'copyright_text', settings: { text: 'Noor Skin & Aesthetics. A demo clinic built with Solvexo. Photos are AI-generated samples.' } },
        ],
      },
    },
    home,
    pages,
    blog: {
      title: 'Journal',
      posts: [
        {
          slug: 'sunscreen-in-lahore-summers', title: 'Sunscreen in Lahore summers: what SPF actually means', excerpt: 'SPF 30 or 50, mineral or chemical, and why "reapply" is the part everyone skips.', coverImage: img('sunscreen.jpg'), authorName: 'Dr Ayesha Khan', tags: ['sun care', 'pigmentation'],
          content: [
            { type: 'paragraph', settings: { text: 'Most of the pigmentation we treat in the clinic was preventable. Not with an expensive cream, but with a sunscreen worn every day, in the right amount, and put on again at lunch.' } },
            { type: 'heading', settings: { text: 'SPF 30 vs SPF 50', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'SPF 30 blocks about 97% of UVB; SPF 50 about 98%. The difference matters less than how much you apply: the amount tested in the lab is two finger-lengths for the face and neck. Most people use a third of that, which turns an SPF 50 into roughly an SPF 15.' } },
            { type: 'heading', settings: { text: 'Mineral or chemical?', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Both work. Mineral (zinc, titanium) suits sensitive and acne-prone skin and works the moment you put it on. Chemical filters feel lighter under makeup and need 15 minutes before sun. Tinted mineral sunscreens also help with melasma because they block visible light.' } },
            { type: 'list', settings: { style: 'bullet', items: ['Two finger-lengths for face and neck', 'Every morning, even indoors near windows', 'Again after lunch, and after sweating', 'Hats and shade still matter'] } },
            { type: 'quote', settings: { text: 'A good sunscreen you will actually wear beats a perfect one that stays in the drawer.', author: 'Dr Ayesha Khan' } },
          ],
        },
        {
          slug: 'five-acne-myths', title: 'Five acne myths our dermatologists hear every week', excerpt: 'Toothpaste, scrubbing, "it is just your diet" and other advice that makes acne worse.', coverImage: img('peel.jpg'), authorName: 'Dr Ayesha Khan', tags: ['acne'],
          content: [
            { type: 'paragraph', settings: { text: 'Acne is a medical condition with well-understood causes: oil, blocked pores, bacteria and inflammation. Most home advice targets none of those and damages the skin barrier instead.' } },
            { type: 'heading', settings: { text: '1. Scrubbing harder clears it', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Physical scrubs spread bacteria and inflame active spots. A gentle cleanser twice a day and a chemical exfoliant chosen by a doctor do the job without the damage.' } },
            { type: 'heading', settings: { text: '2. Toothpaste dries spots overnight', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'It irritates the skin and often leaves a dark mark that lasts longer than the spot would have. Use a spot treatment with benzoyl peroxide or salicylic acid instead.' } },
            { type: 'heading', settings: { text: '3. It is only your diet', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Diet can nudge acne for some people, mostly high-sugar foods and skim milk, but it is rarely the cause and never the whole treatment.' } },
            { type: 'heading', settings: { text: '4. Moisturiser makes it worse', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Skipping moisturiser makes skin produce more oil and makes prescription treatments impossible to tolerate. Use a light, non-comedogenic one.' } },
            { type: 'heading', settings: { text: '5. It will go away on its own', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Sometimes. But scars and marks do not, and they are far harder to treat than the acne itself. Moderate acne that has lasted more than three months deserves a doctor.' } },
          ],
        },
        {
          slug: 'laser-hair-removal-aftercare', title: 'Laser hair removal aftercare: the first 48 hours', excerpt: 'What is normal, what is not, and the three things to avoid after a session.', coverImage: img('laser.jpg'), authorName: 'Dr Hira Siddiqui', tags: ['laser', 'aftercare'],
          content: [
            { type: 'paragraph', settings: { text: 'Mild redness and a feeling of warmth, like a light sunburn, are normal for a few hours after laser hair removal. Here is how to look after the area so the next session works even better.' } },
            { type: 'heading', settings: { text: 'Do', level: 'h2' } },
            { type: 'list', settings: { style: 'bullet', items: ['Apply the aloe gel we give you, morning and night, for two days', 'Wear SPF 50 on any treated area that sees the sun', 'Shave between sessions if you need to; never wax or pluck', 'Keep your next appointment at the interval we set (4 to 6 weeks)'] } },
            { type: 'heading', settings: { text: 'Avoid for 48 hours', level: 'h2' } },
            { type: 'list', settings: { style: 'numbered', items: ['Hot showers, saunas and gyms (heat and sweat irritate the follicles)', 'Perfumed lotions, scrubs and retinoids on the area', 'Direct sun and tanning'] } },
            { type: 'paragraph', settings: { text: 'Blistering, crusting or redness that lasts more than two days is not normal. Message us with a photo and we will see you the same day.' } },
          ],
        },
      ],
    },
    services: [
      { name: 'Skin consultation & analysis', description: 'Thirty minutes with a dermatologist: history, photos under magnification and a written plan with prices. Free with any course.', minutes: 30, price: 3000, buffer: 5, image: 'reception.jpg', minNoticeHours: 2 },
      { name: 'HydraFacial', description: 'Deep cleanse, gentle exfoliation and a serum infusion in one visit. No downtime; visible glow the same day.', minutes: 60, price: 12000, buffer: 15, image: 'hydrafacial.jpg', minNoticeHours: 4 },
      { name: 'Laser hair removal (one area)', description: 'Diode laser for all skin tones. Underarms, upper lip, bikini line or similar. Test patch at the first session.', minutes: 45, price: 6000, buffer: 15, image: 'laser.jpg', minNoticeHours: 4 },
      { name: 'Chemical peel', description: 'A medical peel chosen for your skin at the consultation. Mild flaking for 3 to 5 days.', minutes: 45, price: 9000, buffer: 15, image: 'peel.jpg', minNoticeHours: 12 },
      { name: 'Microneedling', description: 'Collagen induction for scars, pores and fine lines. Numbing cream included; redness for a day.', minutes: 60, price: 15000, buffer: 20, image: 'microneedling.jpg', minNoticeHours: 12 },
      { name: 'Botox (per area)', description: 'Placed by an aesthetic physician for a natural result. Frown lines, forehead or crow\'s feet. Review at two weeks included.', minutes: 30, price: 25000, buffer: 10, image: 'injectables.jpg', minNoticeHours: 24 },
      { name: 'PRP hair restoration', description: 'Your own platelet-rich plasma injected into thinning areas. A course of 3 to 4 sessions, 4 weeks apart.', minutes: 60, price: 18000, buffer: 20, image: 'treatment-room.jpg', minNoticeHours: 24 },
    ],
    hours: { days: [1, 2, 3, 4, 5, 6], start: '10:00', end: '19:00' },
    packages: [
      { service: 'HydraFacial', name: 'Glow course (3 HydraFacials)', sessions: 3, price: 30000, validityDays: 120 },
      { service: 'Laser hair removal (one area)', name: 'Laser course (6 sessions, one area)', sessions: 6, price: 30000, validityDays: 365 },
      { service: 'Chemical peel', name: 'Peel course (3 peels)', sessions: 3, price: 24000, validityDays: 120 },
      { service: 'Microneedling', name: 'Microneedling course (3 sessions)', sessions: 3, price: 40000, validityDays: 180 },
      { service: 'PRP hair restoration', name: 'PRP course (3 sessions)', sessions: 3, price: 50000, validityDays: 180 },
    ],
    providers: [
      { name: 'Dr Ayesha Khan', image: 'dr-ayesha.jpg', services: ['Skin consultation & analysis', 'Chemical peel', 'Microneedling', 'PRP hair restoration'] },
      { name: 'Dr Bilal Ahmed', image: 'dr-bilal.jpg', services: ['Skin consultation & analysis', 'Botox (per area)', 'PRP hair restoration'] },
      { name: 'Dr Hira Siddiqui', image: 'dr-hira.jpg', services: ['HydraFacial', 'Laser hair removal (one area)', 'Microneedling'] },
    ],
    bookingSettings: { allowGuest: true, guestName: 'required', guestPhone: 'required' },
    reviews: [
      { service: 'Chemical peel', provider: 'Dr Ayesha Khan', customer: 'Mahnoor Ali', rating: 5, comment: 'Three peels and my acne is finally calm. Nobody pushed anything extra on me.', daysAgo: 12 },
      { service: 'Laser hair removal (one area)', provider: 'Dr Hira Siddiqui', customer: 'Sana Riaz', rating: 5, comment: 'Painless on their machine and the reminders before each session are a nice touch.', daysAgo: 20 },
      { service: 'Botox (per area)', provider: 'Dr Bilal Ahmed', customer: 'Omar Farooq', rating: 5, comment: 'Suggested less than I asked for. The result looks like me on a good day.', daysAgo: 33 },
      { service: 'HydraFacial', provider: 'Dr Hira Siddiqui', customer: 'Zainab Hussain', rating: 4, comment: 'Lovely glow for my sister\'s wedding. Parking was the only hassle on a Saturday.', daysAgo: 41 },
      { service: 'Microneedling', provider: 'Dr Ayesha Khan', customer: 'Hamza Sheikh', rating: 5, comment: 'Old acne scars are much softer after two sessions. Numbing worked well.', daysAgo: 58 },
      { service: 'Skin consultation & analysis', provider: 'Dr Ayesha Khan', customer: 'Fatima Noor', rating: 5, comment: 'Honest consultation. She explained what would and would not work for melasma.', daysAgo: 70 },
    ],
    products: [
      { name: 'Noor Daily SPF 50 (50 ml)', description: 'A light, tinted mineral sunscreen our doctors recommend for melasma and post-treatment skin. No white cast, sits well under makeup.', price: 2400, stock: 40, sku: 'NOOR-SPF50', image: 'sunscreen.jpg' },
      { name: 'Gentle Cleansing Gel (150 ml)', description: 'Fragrance-free, pH-balanced cleanser for acne-prone and sensitive skin. The one we use in the clinic before every treatment.', price: 1900, stock: 60, sku: 'NOOR-CLEANSE', image: 'cleanser.jpg' },
      { name: 'Vitamin C Glow Serum (30 ml)', description: '10% stabilised vitamin C with ferulic acid for dullness and early pigmentation. Use in the morning, under sunscreen.', price: 4200, stock: 25, sku: 'NOOR-VITC', image: 'serum.jpg' },
    ],
    membership: {
      name: 'Glow Club', description: 'For patients who come every month: 10% off every treatment and product, one free skin analysis a quarter and first pick of new slots.',
      type: 'recurring', amount: 4500, interval: 'month', benefits: ['10% off every treatment and product', 'One free skin analysis every quarter', 'Priority booking on new slots', 'A WhatsApp line to your doctor'], tier: 1,
    },
  };
};
