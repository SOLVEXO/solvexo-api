/* eslint-disable prettier/prettier */
import type { DemoStoreDefinition } from '../demo-store.types';

/**
 * "Pearl Dental Care": a complete family dental clinic on the Service theme, for showing what a dental practice can
 * build with Solvexo (treatments with online booking, three dentists, family plans, smile before/after, a blog, a
 * small shop and a membership plan). Every photo is an AI-generated sample served from the web app's own
 * `/demo/dental-clinic/` folder; every person, price and review is invented. Prices are PKR.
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

export const dentalClinic: DemoStoreDefinition = (img) => {
  const cta = (heading = 'Ready to book your check-up?', text = 'New patients start with a 45-minute check-up and clean. Book online in a minute, or message us on WhatsApp.') =>
    section('svc.cta_band', { heading, text, tone: 'dark', buttonLabel: 'Book a check-up', buttonLink: BOOK, secondLabel: 'See treatments', secondLink: page('treatments') });

  const services = (columns: 2 | 3 = 3) => section('svc.services', { heading: 'Treatments', intro: 'Gentle, modern dentistry with clear prices. Most visits are done in one appointment.', columns }, [
    SLIDE('service', { icon: 'smile', imageUrl: img('checkup.jpg'), title: 'Check-up & clean', text: 'A full examination, digital X-rays if needed and a professional scale and polish. Our most booked visit.', price: 'Rs 3,500', duration: '45 min', buttonLabel: 'Book now', link: BOOK }),
    SLIDE('service', { icon: 'sparkles', imageUrl: img('whitening.jpg'), title: 'Teeth whitening', text: 'In-chair whitening with a take-home top-up kit. Up to eight shades brighter in one hour, safe for enamel.', price: 'Rs 18,000', duration: '60 min', buttonLabel: 'Book now', link: BOOK }),
    SLIDE('service', { icon: 'star', imageUrl: img('aligners.jpg'), title: 'Clear aligners', text: 'Nearly invisible aligners that straighten teeth in 6 to 18 months. Starts with a scan and a 3D preview of your result.', price: 'From Rs 180,000', duration: '6 to 18 months', buttonLabel: 'Book a scan', link: BOOK }),
    SLIDE('service', { icon: 'shield', imageUrl: img('implant.jpg'), title: 'Dental implants', text: 'A titanium root and a ceramic crown that looks and works like your own tooth. Guided placement, lifetime warranty on the implant.', price: 'From Rs 120,000', duration: '2 visits', buttonLabel: 'Book a consultation', link: BOOK }),
    SLIDE('service', { icon: 'heart', imageUrl: img('rootcanal.jpg'), title: 'Root canal treatment', text: 'Painless, single-visit root canals under a microscope, with a crown fitted to protect the tooth afterwards.', price: 'Rs 25,000', duration: '90 min', buttonLabel: 'Book now', link: BOOK }),
    SLIDE('service', { icon: 'users', imageUrl: img('kids.jpg'), title: 'Children\'s dentistry', text: 'Gentle first visits, fluoride, fissure sealants and a sticker at the end. Our paediatric dentist loves nervous kids.', price: 'Rs 2,500', duration: '30 min', buttonLabel: 'Book for your child', link: BOOK }),
  ]);

  const beforeAfter = section('svc.before_after', { heading: 'Smiles we are proud of', intro: 'Drag the handle. Photos are taken by our team, in the same light, with the patient\'s permission.' }, [
    SLIDE('pair', { beforeUrl: img('before.jpg'), afterUrl: img('after.jpg'), beforeLabel: 'Before', afterLabel: 'After', caption: 'Whitening and two composite bonds on the front teeth. One visit, no drilling.' }),
  ]);

  const team = shared('team_grid', { heading: 'Meet your dentists', subheading: 'You see the same dentist every visit, and they explain everything before they start.' }, [
    { type: 'team_member', settings: { name: 'Dr Sara Malik', role: 'Principal Dentist, Cosmetic & Restorative', bio: 'BDS, MSc Restorative Dentistry (UK). 12 years in practice. Plans every smile makeover and sees all new adult patients herself.', imageUrl: img('dr-sara.jpg') } },
    { type: 'team_member', settings: { name: 'Dr Usman Tariq', role: 'Endodontist & Implant Surgeon', bio: 'Microscope root canals and guided implants. Known for root canals that patients fall asleep during.', imageUrl: img('dr-usman.jpg') } },
    { type: 'team_member', settings: { name: 'Dr Amna Raza', role: 'Paediatric Dentist', bio: 'Children from their first tooth to their first braces. Trained in behaviour guidance so visits stay calm.', imageUrl: img('dr-amna.jpg') } },
  ]);

  const testimonials = shared('testimonials', { heading: 'What patients say', layout: 'grid', columns: 3 }, [
    { type: 'testimonial', settings: { quote: 'I had avoided dentists for ten years. Dr Sara explained every step, nothing hurt, and I booked my whole family in the same week.', authorName: 'Ahmed R.', authorRole: 'Check-up & clean' } },
    { type: 'testimonial', settings: { quote: 'A single-visit root canal with no pain, and the price was exactly what the website said. The online booking and reminders are brilliant.', authorName: 'Maryam S.', authorRole: 'Root canal treatment' } },
    { type: 'testimonial', settings: { quote: 'My six-year-old asks when she can go back to the dentist. I did not know that was possible.', authorName: 'Hina K.', authorRole: 'Children\'s dentistry' } },
  ]);

  const faq = shared('faq', { heading: 'Common questions', source: 'blocks' }, [
    { type: 'faq_item', settings: { question: 'Do I need to be an existing patient to book online?', answer: 'No. Anyone can book a check-up, clean, whitening or a children\'s visit directly. Implants, aligners and root canals start with a consultation so the dentist can plan the treatment and give you an exact price.' } },
    { type: 'faq_item', settings: { question: 'How do I pay?', answer: 'You pay at the clinic after your visit: cash, card, JazzCash or Easypaisa. Larger treatments such as implants and aligners can be paid in instalments; ask at the desk.' } },
    { type: 'faq_item', settings: { question: 'Is it going to hurt?', answer: 'Almost never. We use topical numbing before every injection, the wand for painless anaesthesia and a microscope for precise work. Tell us if you are nervous; we have time for that.' } },
    { type: 'faq_item', settings: { question: 'Can I cancel or move an appointment?', answer: 'Yes, free of charge up to 24 hours before, from the link in your confirmation message or by calling us.' } },
    { type: 'faq_item', settings: { question: 'Do you see emergencies?', answer: 'Yes. We keep two emergency slots every day for pain, swelling or a broken tooth. Call us and we will see you the same day.' } },
  ]);

  const showroom = section('svc.showroom', {
    heading: 'Visit the clinic',
    address: 'Pearl Dental Care\n32-B, Main Boulevard\nGulberg III, Lahore',
    hours: 'Monday to Saturday: 09:00 to 20:00\nSunday: emergencies only',
    phone: '+92 42 000 1111',
    email: 'hello@pearldental.demo',
    note: 'Free parking behind the building. Ground floor, no stairs.',
  });

  const home = [
    section('svc.hero', { heading: 'Welcome', proof: 'Rated 4.9 by 2,400+ patients', badge: 'Family dentist · Gulberg Lahore', showBooking: true, bookingTitle: 'Book a check-up', autoplay: true }, [
      SLIDE('slide', { imageUrl: img('hero.jpg'), imageAlt: 'A smiling patient in a bright dental clinic', eyebrow: 'Family dental clinic', heading: 'Gentle dentistry. Honest prices. Smiles that last.', text: 'Check-ups, whitening, aligners, implants and children\'s dentistry in a calm, modern clinic in Gulberg, Lahore.', buttonLabel: 'Book a check-up', link: BOOK, secondLabel: 'See treatments', secondLink: page('treatments') }),
      SLIDE('slide', { imageUrl: img('treatment-room.jpg'), imageAlt: 'A modern dental treatment room', eyebrow: 'Nervous patients welcome', heading: 'Painless is a promise, not a slogan', text: 'Numbing gel before every injection, the wand for painless anaesthesia and a dentist who explains each step before it happens.', buttonLabel: 'Book a check-up', link: BOOK, secondLabel: 'Meet the dentists', secondLink: page('about') }),
    ]),
    section('svc.feature_strip', {}, [
      SLIDE('item', { icon: 'heart', title: 'Painless dentistry', text: 'The wand, numbing gel and a microscope' }),
      SLIDE('item', { icon: 'card', title: 'Clear prices', text: 'Published online and confirmed before we start' }),
      SLIDE('item', { icon: 'clock', title: 'Same-day emergencies', text: 'Two slots kept free every day' }),
      SLIDE('item', { icon: 'shield', title: 'Sterile and safe', text: 'Hospital-grade sterilisation, single-use kits' }),
    ]),
    services(3),
    beforeAfter,
    section('svc.process', { heading: 'Your first visit', intro: 'Forty-five minutes, no pressure, and you leave with a plan you understand.', layout: 'horizontal' }, [
      SLIDE('step', { title: 'Book online', text: 'Pick a dentist and a time. You get a confirmation and a reminder the day before.' }),
      SLIDE('step', { title: 'Examination & X-rays', text: 'A full check of teeth, gums and jaw, with digital X-rays only where they help.' }),
      SLIDE('step', { title: 'Clean & polish', text: 'Ultrasonic scaling and a polish, gentle on sensitive teeth.' }),
      SLIDE('step', { title: 'A written plan', text: 'What we found, what we suggest and what each option costs, in writing, with no obligation.' }),
    ]),
    section('svc.spec_highlights', { heading: 'A clinic you can trust', intro: 'Numbers from our own records, updated every quarter.' }, [
      SLIDE('spec', { value: '2,400+', title: 'Patients', text: 'Families from across Lahore' }),
      SLIDE('spec', { value: '4.9', title: 'Average rating', text: 'From 2,400+ reviews' }),
      SLIDE('spec', { value: '3', title: 'Dentists', text: 'General, endodontics, paediatrics' }),
      SLIDE('spec', { value: '1 visit', title: 'Most root canals', text: 'Done under a microscope' }),
    ]),
    team,
    testimonials,
    section('svc.pricing', { heading: 'Plans that keep the whole family smiling', intro: 'Pay once, visit through the year. Remaining visits are tracked in your account.', note: 'Prices include X-rays and fluoride where needed.' }, [
      SLIDE('plan', { name: 'Family plan', text: '4 check-ups & cleans', price: 'Rs 12,000', period: 'for 4 visits', features: 'Four check-ups and cleans, any family members\nValid for 12 months\nSave Rs 2,000 against single visits\nFree emergency visit if ever needed', buttonLabel: 'Start the Family plan', link: BOOK, highlighted: true, badge: 'Most popular' }),
      SLIDE('plan', { name: 'Bright smile', text: 'Whitening + 2 cleans', price: 'Rs 22,000', period: 'for the course', features: 'In-chair whitening\nTake-home top-up kit\nTwo cleans, six months apart\nShade photos before and after', buttonLabel: 'Book Bright smile', link: BOOK }),
      SLIDE('plan', { name: 'Kids plan', text: '2 visits a year', price: 'Rs 4,500', period: 'for 2 visits', features: 'Two children\'s check-ups\nFluoride at every visit\nFissure sealants when needed\nA sticker, obviously', buttonLabel: 'Start the Kids plan', link: BOOK }),
    ]),
    section('svc.image_grid', { heading: 'Inside the clinic', columns: 4 }, [
      SLIDE('photo', { imageUrl: img('reception.jpg'), caption: 'Reception' }),
      SLIDE('photo', { imageUrl: img('treatment-room.jpg'), caption: 'Surgery 1' }),
      SLIDE('photo', { imageUrl: img('checkup.jpg'), caption: 'A check-up' }),
      SLIDE('photo', { imageUrl: img('kids.jpg'), caption: 'The kids\' room' }),
    ]),
    shared('blog_posts', { heading: 'From the blog', limit: 3 }),
    faq,
    showroom,
    cta(),
  ];

  const pages = [
    {
      slug: 'treatments', title: 'Treatments', seoTitle: 'Treatments and prices', seoDescription: 'Check-ups, whitening, clear aligners, implants, root canals and children\'s dentistry at Pearl Dental Care, Gulberg Lahore. Book online.',
      sections: [
        section('svc.hero', { heading: 'Treatments', badge: 'Prices confirmed before we start' }, [
          SLIDE('slide', { imageUrl: img('checkup.jpg'), imageAlt: 'A dental check-up', eyebrow: 'Treatments', heading: 'Every treatment, with its price and what to expect', text: 'Book check-ups, cleans, whitening and children\'s visits directly. Implants, aligners and root canals start with a consultation.', buttonLabel: 'Book a check-up', link: BOOK, secondLabel: 'Family plans', secondLink: page('pricing') }),
        ]),
        services(3),
        shared('booking', { heading: 'Book online', intro: 'Pick a treatment, a dentist and a time. You pay at the clinic.', layout: 'grid', showPrice: true, showDuration: true, buttonLabel: 'Book' }),
        faq,
        cta(),
      ],
    },
    {
      slug: 'smile-gallery', title: 'Smile gallery', seoTitle: 'Before and after smiles', seoDescription: 'Real patient results from Pearl Dental Care: whitening, bonding, aligners and implants.',
      sections: [
        section('svc.hero', { heading: 'Smile gallery' }, [
          SLIDE('slide', { imageUrl: img('whitening.jpg'), imageAlt: 'A whitening treatment', eyebrow: 'Results', heading: 'Real smiles. Same light. No filters.', text: 'Every photo is taken by our team under the same lamp, with the patient\'s permission, so you can judge the change honestly.', buttonLabel: 'Book a consultation', link: BOOK }),
        ]),
        beforeAfter,
        testimonials,
        cta('Want a smile like these?', 'Every makeover starts with a check-up, photos and a 3D scan, so you can see the result before we begin.'),
      ],
    },
    {
      slug: 'pricing', title: 'Pricing', seoTitle: 'Prices and family plans', seoDescription: 'Transparent prices for every treatment at Pearl Dental Care, plus family plans that save.',
      sections: [
        section('svc.hero', { heading: 'Pricing' }, [
          SLIDE('slide', { imageUrl: img('reception.jpg'), imageAlt: 'The clinic reception', eyebrow: 'Pricing', heading: 'Published prices. Confirmed before we start.', text: 'Every price below includes anaesthesia, X-rays and the materials we use. Plans are cheaper than single visits.', buttonLabel: 'Book a check-up', link: BOOK }),
        ]),
        section('svc.comparison_table', { heading: 'Treatment prices', rows: ['Treatment | Price | Notes', 'Check-up & clean | Rs 3,500 | Includes X-rays if needed', 'Children\'s check-up | Rs 2,500 | Includes fluoride', 'Composite filling | Rs 6,000 | Per tooth, tooth-coloured', 'Teeth whitening | Rs 18,000 | In-chair + home kit', 'Root canal treatment | Rs 25,000 | Single visit, crown extra', 'Ceramic crown | Rs 35,000 | Per tooth', 'Clear aligners | From Rs 180,000 | Scan and 3D preview free', 'Dental implant | From Rs 120,000 | Per tooth, crown included'].join('\n'), note: 'Prices in Pakistani rupees. Pay at the clinic by cash, card, JazzCash or Easypaisa. Instalments available for implants and aligners.' }),
        section('svc.pricing', { heading: 'Family plans', intro: 'Paid once at the first visit. Remaining visits are tracked in your account and we remind you when one is due.' }, [
          SLIDE('plan', { name: 'Family plan', text: '4 check-ups & cleans', price: 'Rs 12,000', period: 'for 4 visits', features: 'Any family members\nValid for 12 months\nSave Rs 2,000\nFree emergency visit', buttonLabel: 'Start now', link: BOOK, highlighted: true, badge: 'Most popular' }),
          SLIDE('plan', { name: 'Bright smile', text: 'Whitening + 2 cleans', price: 'Rs 22,000', period: 'for the course', features: 'In-chair whitening\nTake-home top-up kit\nTwo cleans\nShade photos', buttonLabel: 'Book now', link: BOOK }),
          SLIDE('plan', { name: 'Kids plan', text: '2 visits a year', price: 'Rs 4,500', period: 'for 2 visits', features: 'Two children\'s check-ups\nFluoride every visit\nFissure sealants when needed', buttonLabel: 'Start now', link: BOOK }),
        ]),
        shared('faq', { heading: 'Paying and plans', source: 'blocks' }, [
          { type: 'faq_item', settings: { question: 'Do I pay online when I book?', answer: 'No. You pay at the clinic after your visit. Implants and aligners ask for a deposit at the planning visit.' } },
          { type: 'faq_item', settings: { question: 'Can a plan be shared across the family?', answer: 'Yes. The Family plan\'s four visits can be used by anyone in your household.' } },
          { type: 'faq_item', settings: { question: 'What does the Smile Plan membership include?', answer: 'Two check-ups and cleans a year, 15% off every other treatment and product, and a same-day emergency slot. Rs 2,500 a month, cancel any time from your account.' } },
        ]),
        cta(),
      ],
    },
    {
      slug: 'about', title: 'About', seoTitle: 'About the clinic', seoDescription: 'Pearl Dental Care is a family dental clinic in Gulberg, Lahore, open since 2017.',
      sections: [
        shared('image_with_text', { heading: 'Our story' }, [
          { type: 'image_text_pair', settings: { imageUrl: img('reception.jpg'), heading: 'A dentist you do not dread', body: 'Pearl opened in 2017 with two chairs and one rule: nobody leaves without understanding what we found and what it costs. Today we have three dentists, four surgeries, a microscope, a 3D scanner and 2,400 patients, many of whom used to be scared of dentists.', ctaText: 'Book a check-up', ctaLink: BOOK, imagePosition: 'left' } },
        ]),
        team,
        section('svc.spec_highlights', { heading: 'By the numbers' }, [
          SLIDE('spec', { value: '2017', title: 'Open since' }),
          SLIDE('spec', { value: '2,400+', title: 'Patients' }),
          SLIDE('spec', { value: '4', title: 'Surgeries' }),
          SLIDE('spec', { value: '4.9', title: 'Average rating' }),
        ]),
        showroom,
        cta(),
      ],
    },
    {
      slug: 'contact', title: 'Contact', seoTitle: 'Contact and directions', seoDescription: 'Find Pearl Dental Care on Main Boulevard, Gulberg III, Lahore. Opening hours, phone, email and a message form.',
      sections: [
        showroom,
        shared('contact_form', { heading: 'Send us a message', intro: 'We reply within one working day. For an appointment, booking online is faster; for pain, call us.', buttonLabel: 'Send', successMessage: 'Thank you. We reply within one working day.', showPhone: true }),
        cta('Prefer to just book?', 'Pick a treatment and a time; you can add a note for the dentist on the booking form.'),
      ],
    },
  ];

  return {
    key: 'dental-clinic',
    name: 'Dental clinic',
    description: 'A family dental practice: treatments with online booking, three dentists, family plans, a smile gallery, a blog, a small shop and a membership plan. Service theme, "Dental clinic" style.',
    store: {
      name: 'Pearl Dental Care',
      slug: 'pearl-dental-care',
      tagline: 'Gentle dentistry. Honest prices. Smiles that last.',
      description: 'A family dental clinic in Gulberg, Lahore: check-ups and cleans, whitening, clear aligners, implants, microscope root canals and children\'s dentistry, with clear prices and online booking.',
      currency: 'PKR',
      country: 'PK',
      timezone: 'Asia/Karachi',
      contactEmail: 'hello@pearldental.demo',
      contactPhone: '+92 42 000 1111',
      logo: img('logo.svg'),
      productTypes: ['services_bookings', 'physical_products'],
    },
    theme: {
      themeDefinitionId: 'theme-08-service',
      theme: {
        bgColor: '#F6FBFC', textColor: '#10233A', primaryColor: '#0E7C86', accentColor: '#0E7C86', mutedColor: null, borderColor: '#D7E7EB', saleColor: '#C2410C', starColor: '#F2B135', successColor: null, headingColor: '#10233A',
        font: 'Plus Jakarta Sans', headingFont: 'Sora', headingWeight: 'semibold', headingCase: 'none', headingTracking: 'tight', headingScale: 'large',
        buttonStyle: 'solid', buttonRadius: 'full', buttonCase: 'normal', inputRadius: 'large', sectionRadius: 'large', imageRadius: 'large', productCardRadius: 'large',
        cardStyle: 'flat', cardHover: 'lift', cardTag: 'hide', productImageRatio: 'square', sectionSpacing: 'comfortable', containerWidth: 'standard',
        themeSettings: { svcShape: 'pill', svcCardStyle: 'shadow', svcDarkColor: '#10233A', svcHighlight: '#BDEFF0', svcHeader: 'standard', svcTopBar: 'show', svcBookButton: 'show', svcBookPosition: 'right', svcFooterCta: 'Ready to book your check-up?', svcFooterTone: 'dark', svcMegaStyle: 'columns' },
      },
      header: {
        logoSource: 'store', sticky: true, showSearch: false, showWishlist: false, showAccount: true, showCart: true, showShopMenu: false, includePagesInNav: false, showDefaultBlogLink: false, navAlignment: 'left',
        blocks: [
          { type: 'nav_link', settings: { label: 'Treatments', ...page('treatments') } },
          { type: 'nav_link', settings: { label: 'Smile gallery', ...page('smile-gallery') } },
          { type: 'nav_link', settings: { label: 'Pricing', ...page('pricing') } },
          { type: 'nav_link', settings: { label: 'Dentists', ...page('about') } },
          { type: 'nav_link', settings: { label: 'Shop', linkType: 'search' } },
          { type: 'nav_link', settings: { label: 'Blog', linkType: 'blog' } },
          { type: 'nav_link', settings: { label: 'Contact', ...page('contact') } },
        ],
      },
      footer: {
        showNewsletter: true, newsletterHeading: 'Healthy-teeth tips, once a month', newsletterText: 'Short advice from our dentists for the whole family. No offers, no spam.', showDefaultColumns: false,
        blocks: [
          { type: 'footer_column', settings: { heading: 'Treatments', links: [
            { label: 'Check-up & clean', linkType: 'bookings' }, { label: 'Teeth whitening', linkType: 'bookings' }, { label: 'Clear aligners', linkType: 'bookings' }, { label: 'Dental implants', linkType: 'bookings' }, { label: 'Children\'s dentistry', linkType: 'bookings' },
          ] } },
          { type: 'footer_column', settings: { heading: 'Clinic', links: [
            { label: 'Dentists', ...page('about') }, { label: 'Smile gallery', ...page('smile-gallery') }, { label: 'Pricing', ...page('pricing') }, { label: 'Blog', linkType: 'blog' }, { label: 'Contact', ...page('contact') },
          ] } },
          { type: 'social_link', settings: { platform: 'instagram', url: '' } },
          { type: 'social_link', settings: { platform: 'facebook', url: '' } },
          { type: 'social_link', settings: { platform: 'whatsapp', url: '' } },
          { type: 'copyright_text', settings: { text: 'Pearl Dental Care. A demo clinic built with Solvexo. Photos are AI-generated samples.' } },
        ],
      },
    },
    home,
    pages,
    blog: {
      title: 'Blog',
      posts: [
        {
          slug: 'how-often-should-you-see-a-dentist', title: 'How often should you really see a dentist?', excerpt: 'Six months is a rule of thumb, not a law. Here is how we decide the right interval for you.', coverImage: img('checkup.jpg'), authorName: 'Dr Sara Malik', tags: ['check-ups', 'prevention'],
          content: [
            { type: 'paragraph', settings: { text: 'The six-monthly check-up came from a toothpaste advert in the 1950s. It is a decent default, but the right interval depends on your gums, your diet and how your last two visits went.' } },
            { type: 'heading', settings: { text: 'Every 3 to 4 months', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'If you have gum disease, a lot of tartar, diabetes, braces or aligners, or you smoke. Plaque hardens faster than you can clean it, and a short interval keeps the gums from losing ground.' } },
            { type: 'heading', settings: { text: 'Every 6 months', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Most adults and all children. Long enough to be practical, short enough to catch a small cavity before it needs a root canal.' } },
            { type: 'heading', settings: { text: 'Every 12 months', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Healthy adults with excellent home care and two clean visits in a row. We will tell you when you qualify; most people are surprised how close they are.' } },
            { type: 'list', settings: { style: 'bullet', items: ['Brush twice a day with a fluoride toothpaste, two minutes', 'Floss or use interdental brushes once a day', 'Keep sugary drinks to mealtimes', 'Come in when something feels different, not when it hurts'] } },
            { type: 'quote', settings: { text: 'A check-up you keep beats a perfect routine you skip.', author: 'Dr Sara Malik' } },
          ],
        },
        {
          slug: 'root-canal-myths', title: 'Root canals do not hurt. Here is why people think they do.', excerpt: 'The pain people remember is the toothache before the treatment, not the treatment itself.', coverImage: img('rootcanal.jpg'), authorName: 'Dr Usman Tariq', tags: ['root canal', 'pain-free'],
          content: [
            { type: 'paragraph', settings: { text: 'A root canal removes the inflamed nerve inside a tooth. That nerve is what was hurting. Once it is numb and out, the pain stops, usually before you leave the chair.' } },
            { type: 'heading', settings: { text: 'Why the reputation?', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Decades ago, anaesthesia was less reliable and treatments took three or four visits. Today we use the wand for a painless injection, a microscope to see every canal and modern files that finish most teeth in one sitting.' } },
            { type: 'heading', settings: { text: 'What a visit looks like', level: 'h2' } },
            { type: 'list', settings: { style: 'numbered', items: ['Numbing gel, then a slow, painless injection with the wand', 'A rubber dam keeps the tooth dry and clean', 'The canals are cleaned, shaped and sealed under the microscope', 'A temporary filling, and a crown two weeks later to protect the tooth'] } },
            { type: 'paragraph', settings: { text: 'Mild tenderness when biting for a day or two is normal. Throbbing pain, swelling or a fever is not; message us with a photo and we will see you the same day.' } },
          ],
        },
        {
          slug: 'first-dental-visit-for-kids', title: 'Your child\'s first dental visit: what to expect', excerpt: 'When to come, what we do, and how to talk about it at home so nobody is scared.', coverImage: img('kids.jpg'), authorName: 'Dr Amna Raza', tags: ['children', 'first visit'],
          content: [
            { type: 'paragraph', settings: { text: 'The first visit should happen by the first birthday or within six months of the first tooth. It is short, it is gentle and its main job is to make the second visit easy.' } },
            { type: 'heading', settings: { text: 'What we do', level: 'h2' } },
            { type: 'list', settings: { style: 'bullet', items: ['A look at the teeth and gums while your child sits on your lap', 'Advice on brushing, bottles, dummies and snacks', 'Fluoride varnish if there are teeth to paint', 'A ride in the chair and a sticker, if they want one'] } },
            { type: 'heading', settings: { text: 'How to talk about it at home', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Keep it simple and positive: "the dentist counts your teeth". Avoid "it will not hurt" and any story about your own dentist visits. Let us do the explaining, in words that work for their age.' } },
            { type: 'quote', settings: { text: 'The goal of the first visit is not a perfect examination. It is a child who wants to come back.', author: 'Dr Amna Raza' } },
          ],
        },
      ],
    },
    services: [
      { name: 'Check-up & clean', description: 'A full examination, digital X-rays if needed and a professional scale and polish. Forty-five minutes with your dentist.', minutes: 45, price: 3500, buffer: 10, image: 'checkup.jpg', minNoticeHours: 2 },
      { name: 'Children\'s check-up', description: 'A gentle visit with our paediatric dentist: examination, fluoride and advice for parents. Sticker included.', minutes: 30, price: 2500, buffer: 10, image: 'kids.jpg', minNoticeHours: 2 },
      { name: 'Teeth whitening', description: 'In-chair whitening with a take-home top-up kit. Up to eight shades brighter in one visit, safe for enamel.', minutes: 60, price: 18000, buffer: 15, image: 'whitening.jpg', minNoticeHours: 12 },
      { name: 'Composite filling', description: 'A tooth-coloured filling, matched to your shade, placed in one visit. Price per tooth.', minutes: 45, price: 6000, buffer: 10, image: 'treatment-room.jpg', minNoticeHours: 4 },
      { name: 'Root canal treatment', description: 'A single-visit root canal under the microscope, painless with the wand. Crown fitted at a second visit.', minutes: 90, price: 25000, buffer: 20, image: 'rootcanal.jpg', minNoticeHours: 12 },
      { name: 'Aligner consultation & 3D scan', description: 'A digital scan and a 3D preview of your straightened smile, with an exact price and timeline. Free if you go ahead.', minutes: 30, price: 2000, buffer: 10, image: 'aligners.jpg', minNoticeHours: 12 },
      { name: 'Implant consultation', description: 'An examination, a 3D scan and a written plan with the exact price for one or more implants.', minutes: 45, price: 3000, buffer: 15, image: 'implant.jpg', minNoticeHours: 24 },
    ],
    hours: { days: [1, 2, 3, 4, 5, 6], start: '09:00', end: '20:00' },
    packages: [
      { service: 'Check-up & clean', name: 'Family plan (4 check-ups & cleans)', sessions: 4, price: 12000, validityDays: 365 },
      { service: 'Teeth whitening', name: 'Bright smile (whitening + 2 cleans)', sessions: 3, price: 22000, validityDays: 365 },
      { service: 'Children\'s check-up', name: 'Kids plan (2 visits)', sessions: 2, price: 4500, validityDays: 365 },
      { service: 'Composite filling', name: 'Three fillings', sessions: 3, price: 16000, validityDays: 180 },
    ],
    providers: [
      { name: 'Dr Sara Malik', image: 'dr-sara.jpg', services: ['Check-up & clean', 'Teeth whitening', 'Composite filling', 'Aligner consultation & 3D scan'] },
      { name: 'Dr Usman Tariq', image: 'dr-usman.jpg', services: ['Check-up & clean', 'Root canal treatment', 'Implant consultation', 'Composite filling'] },
      { name: 'Dr Amna Raza', image: 'dr-amna.jpg', services: ['Children\'s check-up', 'Check-up & clean', 'Composite filling'] },
    ],
    bookingSettings: { allowGuest: true, guestName: 'required', guestPhone: 'required' },
    reviews: [
      { service: 'Check-up & clean', provider: 'Dr Sara Malik', customer: 'Ahmed Raza', rating: 5, comment: 'Ten years of avoiding dentists ended here. Every step explained, nothing hurt.', daysAgo: 9 },
      { service: 'Root canal treatment', provider: 'Dr Usman Tariq', customer: 'Maryam Shah', rating: 5, comment: 'One visit, no pain, and the price was exactly what the website said.', daysAgo: 17 },
      { service: 'Children\'s check-up', provider: 'Dr Amna Raza', customer: 'Hina Khalid', rating: 5, comment: 'My six-year-old asks when she can go back. Dr Amna is magic with kids.', daysAgo: 24 },
      { service: 'Teeth whitening', provider: 'Dr Sara Malik', customer: 'Bilal Chaudhry', rating: 4, comment: 'Noticeably whiter in an hour. Slight sensitivity for a day, as they warned.', daysAgo: 38 },
      { service: 'Composite filling', provider: 'Dr Usman Tariq', customer: 'Sadia Imran', rating: 5, comment: 'Could not tell which tooth was filled afterwards. Quick and painless.', daysAgo: 52 },
      { service: 'Check-up & clean', provider: 'Dr Amna Raza', customer: 'Tariq Mehmood', rating: 5, comment: 'Booked online at night, seen two days later. Clean, calm clinic with free parking.', daysAgo: 66 },
    ],
    products: [
      { name: 'Pearl Enamel-Safe Whitening Toothpaste (100 g)', description: 'Low-abrasion whitening toothpaste with fluoride, the one we recommend after in-chair whitening. Gentle on sensitive teeth.', price: 950, stock: 80, sku: 'PEARL-PASTE', image: 'toothpaste.jpg' },
      { name: 'Soft-Bristle Brush Set (3 brushes)', description: 'Three dentist-grade soft brushes with small heads, the right stiffness for gums. Replace every three months.', price: 1200, stock: 60, sku: 'PEARL-BRUSH3', image: 'brush.jpg' },
      { name: 'Aligner & Retainer Cleaning Tablets (30)', description: 'Dissolving tablets that clean aligners and retainers in 15 minutes without scratching. One a day.', price: 1800, stock: 45, sku: 'PEARL-CLEAN30', image: 'tablets.jpg' },
    ],
    membership: {
      name: 'Smile Plan', description: 'For families who want dentistry sorted: two check-ups and cleans a year, 15% off every other treatment and product, and a same-day emergency slot whenever you need one.',
      type: 'recurring', amount: 2500, interval: 'month', benefits: ['Two check-ups and cleans a year', '15% off every other treatment and product', 'Same-day emergency slot', 'Free fluoride for children'], tier: 1,
    },
  };
};
