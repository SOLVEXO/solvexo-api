/* eslint-disable prettier/prettier */
import type { DemoStoreDefinition } from '../demo-store.types';

/**
 * "Mehr Salon & Spa": a complete ladies' salon on the Service theme, for showing what a salon can build with Solvexo
 * (hair, skin, nails and bridal services with online booking, three stylists, service packages, a monthly club, a
 * blog and a small retail shelf of hair products). Every photo is an AI-generated sample served from the web app's
 * own `/demo/salon/` folder; every person, price and review is invented. Prices are PKR.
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

export const salon: DemoStoreDefinition = (img) => {
  const cta = (heading = 'Book your next appointment', text = 'Pick a service, a stylist and a time. Confirmation on WhatsApp, reminders the day before, and no waiting when you arrive.') =>
    section('svc.cta_band', { heading, text, tone: 'dark', buttonLabel: 'Book online', buttonLink: BOOK, secondLabel: 'See prices', secondLink: page('services') });

  const services = (columns: 2 | 3 = 3) => section('svc.services', { heading: 'Hair, skin, nails & bridal', intro: 'Every service is bookable online with the stylist of your choice. Prices are for medium-length hair; long hair is quoted at the desk.', columns }, [
    SLIDE('service', { icon: 'sparkles', imageUrl: img('haircut.jpg'), title: 'Haircut & blow-dry', text: 'A consultation, a precision cut for your face shape and hair type, and a bouncy blow-dry to finish.', price: 'Rs 2,500', duration: '60 min', buttonLabel: 'Book', link: BOOK }),
    SLIDE('service', { icon: 'star', imageUrl: img('colour.jpg'), title: 'Hair colour & balayage', text: 'Global colour, highlights or a hand-painted balayage in ammonia-free colour, with a gloss and blow-dry.', price: 'from Rs 9,000', duration: '2.5 hrs', buttonLabel: 'Book', link: BOOK }),
    SLIDE('service', { icon: 'heart', imageUrl: img('keratin.jpg'), title: 'Keratin smoothing', text: 'Frizz-free, glossy hair for three to four months, even in Karachi humidity. Formaldehyde-free formula.', price: 'from Rs 15,000', duration: '3 hrs', buttonLabel: 'Book', link: BOOK }),
    SLIDE('service', { icon: 'sparkles', imageUrl: img('facial.jpg'), title: 'Signature facial', text: 'Deep cleanse, steam, extraction, a mask chosen for your skin and a ten-minute head massage.', price: 'Rs 4,500', duration: '60 min', buttonLabel: 'Book', link: BOOK }),
    SLIDE('service', { icon: 'check', imageUrl: img('manicure.jpg'), title: 'Manicure & pedicure', text: 'Soak, shape, cuticle care, a scrub, a massage and the polish of your choice. Gel colour available.', price: 'Rs 3,500', duration: '90 min', buttonLabel: 'Book', link: BOOK }),
    SLIDE('service', { icon: 'gift', imageUrl: img('bridal.jpg'), title: 'Bridal makeup', text: 'A trial, the day itself, hair, dupatta setting and touch-up kit. Zoya has done 400 brides and counting.', price: 'from Rs 35,000', duration: '3 hrs', buttonLabel: 'Book a trial', link: BOOK }),
  ]);

  const team = shared('team_grid', { heading: 'Your stylists', subheading: 'Trained, patient and honest about what will suit you. Choose who you book with.' }, [
    { type: 'team_member', settings: { name: 'Mehreen Zafar', role: 'Owner & Senior Hair Stylist', bio: 'Twenty years behind the chair, trained in London and Dubai. Colour, keratin and the haircut you keep coming back for.', imageUrl: img('stylist-mehreen.jpg') } },
    { type: 'team_member', settings: { name: 'Zoya Rahim', role: 'Bridal & Party Makeup Artist', bio: 'Four hundred brides, from mehndi to walima. Soft glam, no cake, and a face that lasts until the last dance.', imageUrl: img('stylist-zoya.jpg') } },
    { type: 'team_member', settings: { name: 'Anum Siddiqui', role: 'Nails, Skin & Threading', bio: 'Clean tools, neat lines and a hand massage people fall asleep to. Our gel manicure specialist.', imageUrl: img('stylist-anum.jpg') } },
  ]);

  const testimonials = shared('testimonials', { heading: 'Clients say', layout: 'grid', columns: 3 }, [
    { type: 'testimonial', settings: { quote: 'Mehreen is the first stylist who told me what would not suit me. Three years later I still will not let anyone else cut my hair.', authorName: 'Sana R.', authorRole: 'Haircut & colour' } },
    { type: 'testimonial', settings: { quote: 'Zoya did my mehndi, baraat and walima. Every look was different, nothing felt heavy, and she was calm when I was not.', authorName: 'Hira M.', authorRole: 'Bridal client' } },
    { type: 'testimonial', settings: { quote: 'Booking online and getting a WhatsApp reminder means I actually keep my monthly mani-pedi. Anum is lovely.', authorName: 'Maryam K.', authorRole: 'Glow Club member' } },
  ]);

  const faq = shared('faq', { heading: 'Questions, answered', source: 'blocks' }, [
    { type: 'faq_item', settings: { question: 'Do I need to book, or can I walk in?', answer: 'Walk-ins are welcome when a chair is free, but booking online guarantees your stylist and your time. You get a WhatsApp confirmation and a reminder the day before.' } },
    { type: 'faq_item', settings: { question: 'Is the salon ladies only?', answer: 'Yes. Mehr is a ladies-only salon with an all-female team, and the windows are frosted. Little boys up to six are welcome with their mothers.' } },
    { type: 'faq_item', settings: { question: 'How are prices worked out for long hair?', answer: 'The prices online are for medium-length hair. Hair below the shoulder blades is quoted at the consultation, usually 20 to 30 percent more, before anything starts.' } },
    { type: 'faq_item', settings: { question: 'How do I pay?', answer: 'Cash, card, JazzCash or Easypaisa at the desk. Bridal bookings take a 30 percent advance by bank transfer to hold the date.' } },
    { type: 'faq_item', settings: { question: 'Can I cancel or move an appointment?', answer: 'Yes, free of charge up to four hours before, from the link in your confirmation message. Bridal dates need seven days notice.' } },
  ]);

  const showroom = section('svc.showroom', {
    heading: 'Find us',
    address: 'Mehr Salon & Spa\n2nd floor, Pearl Arcade, Block 5\nClifton, Karachi',
    hours: 'Tuesday to Sunday: 11:00 to 21:00\nMonday: closed\nBridal bookings from 06:00 by appointment',
    phone: '+92 21 000 3333',
    email: 'hello@mehrsalon.demo',
    note: 'Ladies only. Lift access and parking in the arcade basement.',
  });

  const home = [
    section('svc.hero', { heading: 'Welcome', proof: 'Rated 4.9 by 1,400+ clients', badge: 'Clifton, Karachi · Ladies only', showBooking: true, bookingTitle: 'Book an appointment', autoplay: true }, [
      SLIDE('slide', { imageUrl: img('hero.jpg'), imageAlt: 'The Mehr salon floor', eyebrow: 'Hair · Skin · Nails · Bridal', heading: 'Leave looking like yourself, on a very good day.', text: 'A calm ladies-only salon in Clifton with stylists who listen, products that are gentle, and appointments you book in a tap.', buttonLabel: 'Book online', link: BOOK, secondLabel: 'See services', secondLink: page('services') }),
      SLIDE('slide', { imageUrl: img('bridal.jpg'), imageAlt: 'A bride having her makeup done', eyebrow: 'Bridal season', heading: 'Your wedding face, trialled first.', text: 'Every bridal package includes a trial, so the day itself holds no surprises. Dates for the season go fast.', buttonLabel: 'Book a bridal trial', link: BOOK, secondLabel: 'Bridal packages', secondLink: page('bridal') }),
    ]),
    section('svc.feature_strip', {}, [
      SLIDE('item', { icon: 'users', title: 'Ladies only', text: 'All-female team, frosted windows' }),
      SLIDE('item', { icon: 'clock', title: 'Open till 21:00', text: 'Tuesday to Sunday' }),
      SLIDE('item', { icon: 'shield', title: 'Sterilised tools', text: 'Fresh kit for every client' }),
      SLIDE('item', { icon: 'card', title: 'Pay how you like', text: 'Cash, card, JazzCash, Easypaisa' }),
    ]),
    services(3),
    section('svc.process', { heading: 'How a visit works', intro: 'No waiting, no guessing, no surprises on the bill.', layout: 'horizontal' }, [
      SLIDE('step', { title: 'Book online', text: 'Pick a service, your stylist and a time. Confirmation on WhatsApp.' }),
      SLIDE('step', { title: 'A short consultation', text: 'We look at your hair or skin and agree the plan and the price first.' }),
      SLIDE('step', { title: 'Sit back', text: 'Chai, a magazine and a stylist who is not rushing to the next chair.' }),
      SLIDE('step', { title: 'Rebook in a tap', text: 'Your history is saved, so next time takes ten seconds.' }),
    ]),
    section('svc.spec_highlights', { heading: 'Why Mehr', intro: 'From our booking records, updated every quarter.' }, [
      SLIDE('spec', { value: '1,400+', title: 'Regular clients', text: 'Most rebook within six weeks' }),
      SLIDE('spec', { value: '400+', title: 'Brides', text: 'Since we opened in 2018' }),
      SLIDE('spec', { value: '0', title: 'Harsh chemicals', text: 'Ammonia-free colour, formaldehyde-free keratin' }),
      SLIDE('spec', { value: '4.9', title: 'Average rating', text: 'From 1,400+ reviews' }),
    ]),
    team,
    testimonials,
    section('svc.pricing', { heading: 'Packages & the Glow Club', intro: 'Pay once for a package or join the club and save every month. Everything is tracked in your account.', note: 'Packages are personal and valid from the first visit. The Glow Club is monthly; cancel any time.' }, [
      SLIDE('plan', { name: 'Glow Club', text: 'For the regulars', price: 'Rs 4,000', period: 'per month', features: 'One blow-dry every month\n15% off every service\n10% off the product shelf\nPriority bridal and Eid bookings', buttonLabel: 'Join the club', link: BOOK, highlighted: true, badge: 'Best value' }),
      SLIDE('plan', { name: 'Blow-dry pass', text: '6 blow-dries', price: 'Rs 7,500', period: 'for 6 visits', features: 'Any day, any stylist\nValid 90 days\nBook from your phone', buttonLabel: 'Buy a pass', link: BOOK }),
      SLIDE('plan', { name: 'Mani-pedi 4-pack', text: 'One a month', price: 'Rs 12,000', period: 'for 4 visits', features: 'Classic or gel polish\nValid 120 days\nSave Rs 2,000', buttonLabel: 'Buy a pack', link: BOOK }),
    ]),
    section('svc.image_grid', { heading: 'Inside Mehr', columns: 4 }, [
      SLIDE('photo', { imageUrl: img('interior.jpg'), caption: 'The lounge' }),
      SLIDE('photo', { imageUrl: img('hero.jpg'), caption: 'The styling floor' }),
      SLIDE('photo', { imageUrl: img('pedicure.jpg'), caption: 'The pedicure corner' }),
      SLIDE('photo', { imageUrl: img('hairspa.jpg'), caption: 'The wash and spa room' }),
    ]),
    shared('blog_posts', { heading: 'From the stylists', limit: 3 }),
    faq,
    showroom,
    cta(),
  ];

  const pages = [
    {
      slug: 'services', title: 'Services', seoTitle: 'Services and prices', seoDescription: 'Haircuts, colour, keratin, facials, manicures, pedicures, threading, waxing and makeup at Mehr Salon & Spa, Clifton, Karachi. Book online.',
      sections: [
        section('svc.hero', { heading: 'Services', badge: 'Book up to 30 days ahead' }, [
          SLIDE('slide', { imageUrl: img('colour.jpg'), imageAlt: 'A balayage colour being painted', eyebrow: 'Services & prices', heading: 'Everything on one menu, every price upfront.', text: 'Choose a service and a stylist, then a time. Long hair and extra work are quoted before we start.', buttonLabel: 'Book online', link: BOOK, secondLabel: 'Bridal', secondLink: page('bridal') }),
        ]),
        services(3),
        section('svc.services', { heading: 'Also on the menu', columns: 3 }, [
          SLIDE('service', { icon: 'sparkles', imageUrl: img('threading.jpg'), title: 'Threading & waxing', text: 'Eyebrows, upper lip and full face threading; hot and strip wax for arms, legs and underarms.', price: 'from Rs 1,200', duration: '30 min', buttonLabel: 'Book', link: BOOK }),
          SLIDE('service', { icon: 'heart', imageUrl: img('hairspa.jpg'), title: 'Hair spa & repair', text: 'A deep-conditioning mask, steam and scalp massage for dry, coloured or heat-damaged hair.', price: 'Rs 3,500', duration: '60 min', buttonLabel: 'Book', link: BOOK }),
          SLIDE('service', { icon: 'star', imageUrl: img('pedicure.jpg'), title: 'Party makeup & blow-dry', text: 'Makeup for a mehndi, a dinner or a dholki, with a blow-dry or soft curls to match.', price: 'Rs 8,000', duration: '90 min', buttonLabel: 'Book', link: BOOK }),
        ]),
        shared('booking', { heading: 'Book online', intro: 'Choose a service or a stylist, then a time. Cancel free up to four hours before.', layout: 'grid', showPrice: true, showDuration: true, buttonLabel: 'Book' }),
        faq,
        cta(),
      ],
    },
    {
      slug: 'bridal', title: 'Bridal', seoTitle: 'Bridal makeup and packages', seoDescription: 'Bridal makeup with a trial, hair and dupatta setting for mehndi, baraat and walima at Mehr Salon & Spa, Karachi. Season dates book early.',
      sections: [
        section('svc.hero', { heading: 'Bridal' }, [
          SLIDE('slide', { imageUrl: img('bridal.jpg'), imageAlt: 'A bride at Mehr', eyebrow: 'Bridal', heading: 'One artist, from the trial to the walima.', text: 'Zoya meets you weeks before, trials the look, and is with you on every event. Your mother and sisters can be done alongside you.', buttonLabel: 'Book a bridal trial', link: BOOK }),
        ]),
        section('svc.comparison_table', { heading: 'Bridal packages', rows: ['| Signature bride | Three-event bride | Party & family', 'Trial | Included | Included | No', 'Events | One (baraat or walima) | Mehndi, baraat and walima | Per event', 'Hair & dupatta | Included | Included | Included', 'Touch-up kit | Included | Included | No', 'At home or at the salon | Salon | Salon or your home (Karachi) | Salon', 'Price | Rs 35,000 | Rs 85,000 | Rs 8,000 per person'].join('\n'), note: 'A 30 percent advance by bank transfer holds your date. Dates in November, December and after Eid go first.' }),
        section('svc.pricing', { heading: 'Pick your package' }, [
          SLIDE('plan', { name: 'Signature bride', text: 'One event', price: 'Rs 35,000', period: 'per event', features: 'A trial two weeks before\nMakeup, hair and dupatta\nTouch-up kit', buttonLabel: 'Book a trial', link: BOOK }),
          SLIDE('plan', { name: 'Three-event bride', text: 'Mehndi, baraat, walima', price: 'Rs 85,000', period: 'for three events', features: 'A trial for every look\nAt the salon or your home\nMother and sisters at 20% off', buttonLabel: 'Book a trial', link: BOOK, highlighted: true, badge: 'Most booked' }),
          SLIDE('plan', { name: 'Party & family', text: 'Guests and family', price: 'Rs 8,000', period: 'per person', features: 'Makeup and blow-dry\nGroup bookings up to eight\nSame-day touch-up', buttonLabel: 'Book', link: BOOK }),
        ]),
        shared('faq', { heading: 'Bridal questions', source: 'blocks' }, [
          { type: 'faq_item', settings: { question: 'When should I book?', answer: 'As soon as you have a date. Season dates (November to January, and the weeks after Eid) are usually full six to eight weeks ahead.' } },
          { type: 'faq_item', settings: { question: 'What happens at the trial?', answer: 'Bring your outfit photos and jewellery. Zoya does the full look, you wear it for the evening, and you tell us what to change. The trial is included in every bridal package.' } },
          { type: 'faq_item', settings: { question: 'Can you come to my home or the venue?', answer: 'Yes, within Karachi, for the three-event package. Early starts from 06:00 are fine.' } },
        ]),
        cta('Dates go fast in season', 'Book a trial now and hold your date with a 30 percent advance.'),
      ],
    },
    {
      slug: 'about', title: 'About', seoTitle: 'About the salon', seoDescription: 'Mehr Salon & Spa is an independent ladies-only salon in Clifton, Karachi, open since 2018.',
      sections: [
        shared('image_with_text', { heading: 'Our story' }, [
          { type: 'image_text_pair', settings: { imageUrl: img('interior.jpg'), heading: 'A salon that listens', body: 'Mehreen opened Mehr in 2018 with three chairs and one rule: nobody leaves with a cut or colour they did not ask for. Today we are a team of nine, a spa room, a nail bar and a bridal suite, and the rule has not changed. Every service starts with a consultation, every price is agreed first, and every tool is sterilised between clients.', ctaText: 'Book online', ctaLink: BOOK, imagePosition: 'left' } },
        ]),
        team,
        section('svc.spec_highlights', { heading: 'By the numbers' }, [
          SLIDE('spec', { value: '2018', title: 'Open since' }),
          SLIDE('spec', { value: '1,400+', title: 'Regular clients' }),
          SLIDE('spec', { value: '9', title: 'Stylists and therapists' }),
          SLIDE('spec', { value: '4.9', title: 'Average rating' }),
        ]),
        showroom,
        cta(),
      ],
    },
    {
      slug: 'contact', title: 'Contact', seoTitle: 'Contact and directions', seoDescription: 'Find Mehr Salon & Spa in Pearl Arcade, Block 5, Clifton, Karachi. Opening hours, phone, email and a message form.',
      sections: [
        showroom,
        shared('contact_form', { heading: 'Send us a message', intro: 'Group bookings, bridal dates, a product question or anything else. We reply within one working day.', buttonLabel: 'Send', successMessage: 'Thank you. We reply within one working day.', showPhone: true }),
        cta('Rather just book?', 'Pick a service and a time online; we confirm on WhatsApp.'),
      ],
    },
  ];

  return {
    key: 'salon',
    name: 'Salon & spa',
    description: 'A ladies\' hair and beauty salon: hair, skin, nail and bridal services with online booking, three stylists, packages and a monthly club, a blog and a small product shelf. Service theme, "Salon" style.',
    store: {
      name: 'Mehr Salon & Spa',
      slug: 'mehr-salon-spa',
      tagline: 'Leave looking like yourself, on a very good day.',
      description: 'A ladies-only hair and beauty salon in Clifton, Karachi: haircuts, colour, keratin, facials, nails, threading, party and bridal makeup, with online booking and a monthly Glow Club.',
      currency: 'PKR',
      country: 'PK',
      timezone: 'Asia/Karachi',
      contactEmail: 'hello@mehrsalon.demo',
      contactPhone: '+92 21 000 3333',
      logo: img('logo.svg'),
      productTypes: ['services_bookings', 'physical_products'],
    },
    theme: {
      themeDefinitionId: 'theme-08-service',
      theme: {
        bgColor: '#FFF9F7', textColor: '#2A1F1D', primaryColor: '#B5566B', accentColor: '#C89B6D', mutedColor: null, borderColor: '#F0E1DC', saleColor: '#B4453A', starColor: '#C89B6D', successColor: null, headingColor: '#2A1F1D',
        font: 'DM Sans', headingFont: 'Playfair Display', headingWeight: 'medium', headingTracking: 'tight', headingScale: 'large',
        buttonStyle: 'solid', buttonRadius: 'full', inputRadius: 'medium', sectionRadius: 'large', imageRadius: 'large', productCardRadius: 'large',
        cardStyle: 'flat', cardHover: 'lift', cardTag: 'hide', productImageRatio: 'square', sectionSpacing: 'comfortable', containerWidth: 'standard',
        themeSettings: { svcShape: 'rounded', svcCardStyle: 'shadow', svcDarkColor: '#2A1F1D', svcHighlight: '#F6D6DC', svcHeader: 'standard', svcTopBar: 'show', svcBookButton: 'show', svcBookPosition: 'right', svcFooterCta: 'Book your next appointment', svcFooterTone: 'dark', svcMegaStyle: 'columns' },
      },
      header: {
        logoSource: 'store', sticky: true, showSearch: false, showWishlist: false, showAccount: true, showCart: true, showShopMenu: false, includePagesInNav: false, showDefaultBlogLink: false, navAlignment: 'left',
        blocks: [
          { type: 'nav_link', settings: { label: 'Services', ...page('services') } },
          { type: 'nav_link', settings: { label: 'Bridal', ...page('bridal') } },
          { type: 'nav_link', settings: { label: 'Stylists', ...page('about') } },
          { type: 'nav_link', settings: { label: 'Shop', linkType: 'search' } },
          { type: 'nav_link', settings: { label: 'Blog', linkType: 'blog' } },
          { type: 'nav_link', settings: { label: 'Contact', ...page('contact') } },
        ],
      },
      footer: {
        showNewsletter: true, newsletterHeading: 'Offers and open slots', newsletterText: 'Last-minute openings, seasonal offers and one hair tip a month. No spam.', showDefaultColumns: false,
        blocks: [
          { type: 'footer_column', settings: { heading: 'Book', links: [
            { label: 'Services & prices', ...page('services') }, { label: 'Bridal', ...page('bridal') }, { label: 'Book online', linkType: 'bookings' }, { label: 'Glow Club', ...page('services') },
          ] } },
          { type: 'footer_column', settings: { heading: 'Salon', links: [
            { label: 'Stylists', ...page('about') }, { label: 'Blog', linkType: 'blog' }, { label: 'Shop', linkType: 'search' }, { label: 'Contact', ...page('contact') },
          ] } },
          { type: 'social_link', settings: { platform: 'instagram', url: '' } },
          { type: 'social_link', settings: { platform: 'facebook', url: '' } },
          { type: 'social_link', settings: { platform: 'tiktok', url: '' } },
          { type: 'copyright_text', settings: { text: 'Mehr Salon & Spa. A demo salon built with Solvexo. Photos are AI-generated samples.' } },
        ],
      },
    },
    home,
    pages,
    blog: {
      title: 'Blog',
      posts: [
        {
          slug: 'hair-care-in-karachi-humidity', title: 'Hair care in Karachi humidity: what actually works', excerpt: 'Frizz is moisture getting into dry hair. Fix the dryness and the humidity stops winning.', coverImage: img('hairspa.jpg'), authorName: 'Mehreen Zafar', tags: ['hair care', 'frizz'],
          content: [
            { type: 'paragraph', settings: { text: 'Every client asks the same thing between April and October: why does my hair look fine at home and a mess by lunchtime? The answer is that frizz is thirsty hair pulling moisture from the air. The fix is not more spray; it is less dryness.' } },
            { type: 'heading', settings: { text: 'The four habits', level: 'h2' } },
            { type: 'list', settings: { style: 'bullet', items: ['Wash with a sulphate-free shampoo, twice a week, not daily', 'Condition from the ears down, every wash, and leave it two minutes', 'A pea of serum on damp hair, then nothing else until it is dry', 'A deep mask once a week, or a hair spa once a month if you colour'] } },
            { type: 'heading', settings: { text: 'When to consider keratin', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'If you blow-dry or straighten more than twice a week, a formaldehyde-free keratin treatment will save you hours and heat damage for three to four months. Book a consultation first; it is not for everyone.' } },
            { type: 'quote', settings: { text: 'Hydrated hair does not frizz. Everything else is a cover-up.', author: 'Mehreen Zafar' } },
          ],
        },
        {
          slug: 'bridal-timeline-eight-weeks', title: 'Your bridal beauty timeline: eight weeks to the baraat', excerpt: 'What to book, and when, so your skin, hair and nails peak on the right day.', coverImage: img('bridal.jpg'), authorName: 'Zoya Rahim', tags: ['bridal', 'planning'],
          content: [
            { type: 'paragraph', settings: { text: 'Brides who look rested on the day did not do everything the week before. Here is the order that works, counted back from the baraat.' } },
            { type: 'heading', settings: { text: 'The plan', level: 'h2' } },
            { type: 'list', settings: { style: 'numbered', items: ['Eight weeks: book your artist and have your makeup trial with your outfit photos', 'Six weeks: a facial, then one every two weeks; no new products after this', 'Four weeks: colour or keratin if you want it, so it settles', 'Two weeks: a trim, a hair spa, and your final trial if anything changed', 'Three days: threading, waxing and a hydrating facial, nothing with extraction', 'The day before: manicure, pedicure, an early night'] } },
            { type: 'heading', settings: { text: 'What to skip', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'A new facial brand, a drastic haircut or a first-ever treatment in the last two weeks. The day is not the time to find out your skin reacts.' } },
          ],
        },
        {
          slug: 'keratin-vs-rebonding', title: 'Keratin vs rebonding: which one is right for your hair?', excerpt: 'They are not the same treatment. One smooths, one restructures, and only one grows out gracefully.', coverImage: img('keratin.jpg'), authorName: 'Mehreen Zafar', tags: ['keratin', 'treatments'],
          content: [
            { type: 'paragraph', settings: { text: 'Both promise straight, glossy hair. Rebonding permanently breaks and resets the bonds in the hair, so it is pin-straight until it grows out, with a visible line where new hair starts. Keratin coats and smooths the hair for three to four months, keeps your natural movement, and fades evenly.' } },
            { type: 'heading', settings: { text: 'Choose keratin if', level: 'h2' } },
            { type: 'list', settings: { style: 'bullet', items: ['You want less frizz and faster blow-dries, not a different texture', 'Your hair is coloured or fine', 'You would rather top up every few months than commit for a year'] } },
            { type: 'heading', settings: { text: 'Choose rebonding if', level: 'h2' } },
            { type: 'list', settings: { style: 'bullet', items: ['You want poker-straight hair and are happy to maintain the regrowth', 'Your hair is thick, healthy and uncoloured'] } },
            { type: 'paragraph', settings: { text: 'Unsure? Book a consultation and we will look at your hair before anything is decided. We do not do rebonding on damaged or colour-treated hair, full stop.' } },
          ],
        },
      ],
    },
    services: [
      { name: 'Haircut & blow-dry', description: 'A consultation, a precision cut for your face shape and hair type, and a blow-dry to finish.', minutes: 60, price: 2500, buffer: 10, image: 'haircut.jpg', minNoticeHours: 2 },
      { name: 'Blow-dry & styling', description: 'A wash and a bouncy blow-dry, soft curls or a sleek finish for the evening.', minutes: 45, price: 1500, buffer: 5, image: 'haircut.jpg', minNoticeHours: 2 },
      { name: 'Hair colour & balayage', description: 'Global colour, highlights or a hand-painted balayage in ammonia-free colour, with a gloss and blow-dry. Long hair quoted at the consultation.', minutes: 150, price: 9000, buffer: 15, image: 'colour.jpg', minNoticeHours: 12 },
      { name: 'Keratin smoothing treatment', description: 'A formaldehyde-free keratin treatment for frizz-free, glossy hair for three to four months.', minutes: 180, price: 15000, buffer: 15, image: 'keratin.jpg', minNoticeHours: 24 },
      { name: 'Signature facial', description: 'Deep cleanse, steam, extraction, a mask chosen for your skin and a ten-minute head massage.', minutes: 60, price: 4500, buffer: 10, image: 'facial.jpg', minNoticeHours: 2 },
      { name: 'Manicure & pedicure', description: 'Soak, shape, cuticle care, a scrub, a massage and the polish of your choice. Gel colour available.', minutes: 90, price: 3500, buffer: 10, image: 'manicure.jpg', minNoticeHours: 2 },
      { name: 'Threading & waxing', description: 'Eyebrows, upper lip and full face threading; hot and strip wax for arms, legs and underarms.', minutes: 30, price: 1200, buffer: 5, image: 'threading.jpg', minNoticeHours: 1 },
      { name: 'Hair spa & repair', description: 'A deep-conditioning mask, steam and scalp massage for dry, coloured or heat-damaged hair.', minutes: 60, price: 3500, buffer: 10, image: 'hairspa.jpg', minNoticeHours: 2 },
      { name: 'Party makeup & blow-dry', description: 'Makeup for a mehndi, a dinner or a dholki, with a blow-dry or soft curls to match.', minutes: 90, price: 8000, buffer: 15, image: 'pedicure.jpg', minNoticeHours: 12 },
      { name: 'Bridal makeup', description: 'A trial, the day itself, hair, dupatta setting and a touch-up kit. Three-event and at-home packages available.', minutes: 180, price: 35000, buffer: 30, image: 'bridal.jpg', minNoticeHours: 168 },
    ],
    hours: { days: [0, 2, 3, 4, 5, 6], start: '11:00', end: '21:00' },
    packages: [
      { service: 'Blow-dry & styling', name: 'Blow-dry pass (6 visits)', sessions: 6, price: 7500, validityDays: 90 },
      { service: 'Manicure & pedicure', name: 'Mani-pedi 4-pack', sessions: 4, price: 12000, validityDays: 120 },
      { service: 'Signature facial', name: 'Facial 3-pack', sessions: 3, price: 12000, validityDays: 120 },
      { service: 'Bridal makeup', name: 'Three-event bride', sessions: 3, price: 85000, validityDays: 120 },
    ],
    providers: [
      { name: 'Mehreen Zafar', image: 'stylist-mehreen.jpg', services: ['Haircut & blow-dry', 'Blow-dry & styling', 'Hair colour & balayage', 'Keratin smoothing treatment', 'Hair spa & repair'] },
      { name: 'Zoya Rahim', image: 'stylist-zoya.jpg', services: ['Bridal makeup', 'Party makeup & blow-dry', 'Signature facial', 'Blow-dry & styling'] },
      { name: 'Anum Siddiqui', image: 'stylist-anum.jpg', services: ['Manicure & pedicure', 'Threading & waxing', 'Signature facial', 'Hair spa & repair'] },
    ],
    bookingSettings: { allowGuest: true, guestName: 'required', guestPhone: 'required' },
    reviews: [
      { service: 'Haircut & blow-dry', provider: 'Mehreen Zafar', customer: 'Sana Riaz', rating: 5, comment: 'Mehreen told me the fringe I wanted would not suit me and showed me what would. She was right. Three years and counting.', daysAgo: 5 },
      { service: 'Bridal makeup', provider: 'Zoya Rahim', customer: 'Hira Malik', rating: 5, comment: 'Mehndi, baraat and walima, three different looks, nothing heavy, and she was calm when I was not.', daysAgo: 12 },
      { service: 'Manicure & pedicure', provider: 'Anum Siddiqui', customer: 'Maryam Khan', rating: 5, comment: 'Clean tools, neat gel, and the hand massage is worth the price alone. The WhatsApp reminder keeps me regular.', daysAgo: 19 },
      { service: 'Keratin smoothing treatment', provider: 'Mehreen Zafar', customer: 'Ayesha Tariq', rating: 5, comment: 'Four months of no frizz in Karachi. Honest consultation first about what it would and would not do.', daysAgo: 31 },
      { service: 'Signature facial', provider: 'Anum Siddiqui', customer: 'Rabia Shah', rating: 4, comment: 'Relaxing and my skin looked brighter for a week. Would have liked a slightly longer massage.', daysAgo: 44 },
      { service: 'Party makeup & blow-dry', provider: 'Zoya Rahim', customer: 'Nida Hussain', rating: 5, comment: 'Booked online at 4, done by 6, and the makeup lasted the whole dholki. Easy.', daysAgo: 58 },
    ],
    products: [
      { name: 'Mehr Argan Hair Serum (100 ml)', description: 'A light argan and jojoba serum that tames frizz without weighing hair down. A pea-sized amount on damp hair.', price: 2200, stock: 60, sku: 'MEHR-SERUM100', image: 'serum.jpg' },
      { name: 'Mehr Repair Hair Mask (250 ml)', description: 'A deep-conditioning mask with keratin and shea for dry, coloured or heat-damaged hair. Once a week, ten minutes.', price: 2800, stock: 45, sku: 'MEHR-MASK250', image: 'mask.jpg' },
      { name: 'The Nude Edit Nail Polish Set (6 shades)', description: 'Six chip-resistant nude and rose shades chosen by Anum, in a gift box. Vegan, 10-free formula.', price: 3200, stock: 35, sku: 'MEHR-NUDE6', image: 'polish.jpg' },
    ],
    membership: {
      name: 'Glow Club', description: 'One blow-dry every month, 15% off every service, 10% off the product shelf and priority booking for bridal and Eid dates. Monthly, cancel any time.',
      type: 'recurring', amount: 4000, interval: 'month', benefits: ['One blow-dry every month', '15% off every service', '10% off the product shelf', 'Priority bridal and Eid bookings'], tier: 1,
    },
  };
};
