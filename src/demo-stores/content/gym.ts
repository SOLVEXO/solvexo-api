/* eslint-disable prettier/prettier */
import type { DemoStoreDefinition } from '../demo-store.types';

/**
 * "Forge Fitness Club": a complete gym on the Service theme, for showing what a fitness business can build with
 * Solvexo (classes and personal training with online booking, three coaches, class passes, a monthly membership, a
 * blog and a small supplements shop). Every photo is an AI-generated sample served from the web app's own
 * `/demo/gym/` folder; every person, price and review is invented. Prices are PKR.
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

export const gym: DemoStoreDefinition = (img) => {
  const cta = (heading = 'Start with a free week', text = 'Seven days, every class, no card needed. Book a trial day online and we will show you around.') =>
    section('svc.cta_band', { heading, text, tone: 'dark', buttonLabel: 'Book a trial', buttonLink: BOOK, secondLabel: 'See memberships', secondLink: page('memberships') });

  const classes = (columns: 2 | 3 = 3) => section('svc.services', { heading: 'Classes & training', intro: 'Book a spot online. Members get classes included; everyone else can pay per class.', columns }, [
    SLIDE('service', { icon: 'bolt', imageUrl: img('hiit.jpg'), title: 'HIIT', text: 'Forty-five minutes of intervals that burn for hours. Scaled for every level; the coach gives you the option that fits.', price: 'Rs 1,200', duration: '45 min', buttonLabel: 'Book a spot', link: BOOK }),
    SLIDE('service', { icon: 'users', imageUrl: img('boxing.jpg'), title: 'Boxing fitness', text: 'Pads, bags and footwork. No sparring, no bruises, just the best stress relief in Lahore.', price: 'Rs 1,500', duration: '60 min', buttonLabel: 'Book a spot', link: BOOK }),
    SLIDE('service', { icon: 'heart', imageUrl: img('yoga.jpg'), title: 'Yoga & mobility', text: 'Slow, strong and good for lifters. Morning flows and evening stretch sessions in the quiet studio.', price: 'Rs 1,000', duration: '60 min', buttonLabel: 'Book a spot', link: BOOK }),
    SLIDE('service', { icon: 'clock', imageUrl: img('spin.jpg'), title: 'Spin', text: 'Music, lights and a bike that measures everything. Forty-five minutes, up to 600 calories.', price: 'Rs 1,200', duration: '45 min', buttonLabel: 'Book a spot', link: BOOK }),
    SLIDE('service', { icon: 'star', imageUrl: img('pt.jpg'), title: 'Personal training', text: 'One-to-one with a certified coach: a plan for your goal, every rep watched, progress measured monthly.', price: 'Rs 3,000', duration: '60 min', buttonLabel: 'Book a session', link: BOOK }),
    SLIDE('service', { icon: 'sparkles', imageUrl: img('nutrition.jpg'), title: 'Nutrition coaching', text: 'A desi-friendly meal plan built around what you actually eat, with a check-in every two weeks.', price: 'Rs 4,000', duration: '45 min', buttonLabel: 'Book a consultation', link: BOOK }),
  ]);

  const team = shared('team_grid', { heading: 'Your coaches', subheading: 'Certified, patient and here every day. Say hello; they remember names.' }, [
    { type: 'team_member', settings: { name: 'Ali Hassan', role: 'Head Coach, Strength & Conditioning', bio: 'NSCA-certified. Former national-level sprinter. Runs the strength programme and the Saturday powerlifting club.', imageUrl: img('coach-ali.jpg') } },
    { type: 'team_member', settings: { name: 'Sana Qureshi', role: 'Yoga, Mobility & Women\'s Fitness', bio: '500-hour yoga teacher and pre/post-natal specialist. Leads the women-only mornings and the evening stretch class.', imageUrl: img('coach-sana.jpg') } },
    { type: 'team_member', settings: { name: 'Hamza Sheikh', role: 'Boxing & HIIT Coach', bio: 'Amateur boxing champion turned coach. His HIIT classes fill up first; book early.', imageUrl: img('coach-hamza.jpg') } },
  ]);

  const testimonials = shared('testimonials', { heading: 'Members say', layout: 'grid', columns: 3 }, [
    { type: 'testimonial', settings: { quote: 'Lost 14 kg in six months with Ali\'s programme and Sana\'s meal plan. The app reminders and class booking kept me honest.', authorName: 'Usman T.', authorRole: 'Member since 2024' } },
    { type: 'testimonial', settings: { quote: 'As a woman I wanted a gym where I felt comfortable. The women-only mornings and the coaches made it easy from day one.', authorName: 'Fatima A.', authorRole: 'Yoga & strength' } },
    { type: 'testimonial', settings: { quote: 'Hamza\'s boxing class is the highlight of my week. Clean gym, never queueing for a rack, and the booking just works.', authorName: 'Bilal R.', authorRole: 'Boxing fitness' } },
  ]);

  const faq = shared('faq', { heading: 'Questions, answered', source: 'blocks' }, [
    { type: 'faq_item', settings: { question: 'Can I try before I join?', answer: 'Yes. Book a trial day online: a tour, a free class and open-gym access for the day. New members also get a free week when they sign up on the spot.' } },
    { type: 'faq_item', settings: { question: 'Do I need to book classes?', answer: 'Yes, so nobody turns up to a full room. Book from the website or the app up to seven days ahead; cancel free up to two hours before.' } },
    { type: 'faq_item', settings: { question: 'Is there a women-only time?', answer: 'Every day from 09:00 to 12:00 the whole floor and the studio are women only, with female coaches on duty.' } },
    { type: 'faq_item', settings: { question: 'How do I pay for membership?', answer: 'Monthly, at the front desk by cash, card, JazzCash or Easypaisa. The Forge membership can be cancelled any time from your account; no lock-in.' } },
    { type: 'faq_item', settings: { question: 'Is there parking and are there showers?', answer: 'Both. Thirty parking spaces behind the building, lockers, showers and towels included in every membership.' } },
  ]);

  const showroom = section('svc.showroom', {
    heading: 'Find us',
    address: 'Forge Fitness Club\nPlot 14, Block G\nJohar Town, Lahore',
    hours: 'Monday to Saturday: 06:00 to 23:00\nSunday: 08:00 to 20:00\nWomen only: daily 09:00 to 12:00',
    phone: '+92 42 000 2222',
    email: 'hello@forgefitness.demo',
    note: 'Free parking behind the building. Lockers, showers and towels included.',
  });

  const home = [
    section('svc.hero', { heading: 'Welcome', proof: 'Rated 4.8 by 1,900+ members', badge: 'Johar Town · Open 06:00 to 23:00', showBooking: true, bookingTitle: 'Book a trial day', autoplay: true }, [
      SLIDE('slide', { imageUrl: img('hero.jpg'), imageAlt: 'The Forge Fitness gym floor', eyebrow: 'Gym · Classes · Coaching', heading: 'Stronger every week. Starting this one.', text: 'A clean, serious gym in Johar Town with real coaches, 40 classes a week and a free week to see if it is for you.', buttonLabel: 'Book a trial', link: BOOK, secondLabel: 'See classes', secondLink: page('classes') }),
      SLIDE('slide', { imageUrl: img('studio.jpg'), imageAlt: 'A group class in the studio', eyebrow: '40 classes a week', heading: 'HIIT, boxing, yoga, spin. Booked in a tap.', text: 'Every class has a coach, a cap on numbers and a spot you can book from your phone.', buttonLabel: 'See the timetable', link: page('classes'), secondLabel: 'Memberships', secondLink: page('memberships') }),
    ]),
    section('svc.feature_strip', {}, [
      SLIDE('item', { icon: 'clock', title: 'Open 06:00 to 23:00', text: 'Six days a week, Sundays 08:00 to 20:00' }),
      SLIDE('item', { icon: 'users', title: 'Women-only mornings', text: 'Every day 09:00 to 12:00' }),
      SLIDE('item', { icon: 'star', title: 'Certified coaches', text: 'On the floor at all times' }),
      SLIDE('item', { icon: 'card', title: 'No lock-in', text: 'Monthly, cancel any time' }),
    ]),
    classes(3),
    section('svc.process', { heading: 'Your first week', intro: 'Free, no card, no pressure.', layout: 'horizontal' }, [
      SLIDE('step', { title: 'Book a trial day', text: 'Pick a day online. We meet you at the desk and show you around.' }),
      SLIDE('step', { title: 'Try a class', text: 'Your first class is on us. HIIT, boxing, yoga or spin, your choice.' }),
      SLIDE('step', { title: 'Get assessed', text: 'A free body-composition scan and a chat with a coach about your goal.' }),
      SLIDE('step', { title: 'Train with a plan', text: 'Join, get your programme in the app and start.' }),
    ]),
    section('svc.spec_highlights', { heading: 'The numbers', intro: 'From our own records, updated every quarter.' }, [
      SLIDE('spec', { value: '1,900+', title: 'Members', text: 'And a cap so it never feels crowded' }),
      SLIDE('spec', { value: '40', title: 'Classes a week', text: 'Across two studios' }),
      SLIDE('spec', { value: '1,200 m²', title: 'Training floor', text: 'Free weights, racks, cardio, turf' }),
      SLIDE('spec', { value: '4.8', title: 'Average rating', text: 'From 1,900+ reviews' }),
    ]),
    team,
    testimonials,
    section('svc.pricing', { heading: 'Memberships & passes', intro: 'Pay monthly or buy a pass. Everything is tracked in your account.', note: 'Prices include lockers, showers and towels. Cancel the monthly plan any time.' }, [
      SLIDE('plan', { name: 'Forge membership', text: 'Everything, every day', price: 'Rs 8,000', period: 'per month', features: 'Open gym 06:00 to 23:00\nAll 40 classes a week\nFree body scan every month\n10% off personal training and the shop', buttonLabel: 'Join Forge', link: BOOK, highlighted: true, badge: 'Most popular' }),
      SLIDE('plan', { name: 'Class pass', text: '12 classes', price: 'Rs 12,000', period: 'for 12 classes', features: 'Any class, any day\nValid for 60 days\nBook from the app\nNo membership needed', buttonLabel: 'Buy a pass', link: BOOK }),
      SLIDE('plan', { name: 'PT 10-pack', text: '10 sessions with a coach', price: 'Rs 25,000', period: 'for 10 sessions', features: 'Ten 60-minute sessions\nYour own programme\nMonthly progress scan\nValid for 90 days', buttonLabel: 'Start coaching', link: BOOK }),
    ]),
    section('svc.image_grid', { heading: 'Inside Forge', columns: 4 }, [
      SLIDE('photo', { imageUrl: img('floor.jpg'), caption: 'The main floor' }),
      SLIDE('photo', { imageUrl: img('studio.jpg'), caption: 'Studio 1' }),
      SLIDE('photo', { imageUrl: img('boxing.jpg'), caption: 'The boxing corner' }),
      SLIDE('photo', { imageUrl: img('spin.jpg'), caption: 'Spin studio' }),
    ]),
    shared('blog_posts', { heading: 'From the coaches', limit: 3 }),
    faq,
    showroom,
    cta(),
  ];

  const pages = [
    {
      slug: 'classes', title: 'Classes', seoTitle: 'Classes and personal training', seoDescription: 'HIIT, boxing, yoga, spin, personal training and nutrition coaching at Forge Fitness Club, Johar Town, Lahore. Book online.',
      sections: [
        section('svc.hero', { heading: 'Classes', badge: 'Book up to 7 days ahead' }, [
          SLIDE('slide', { imageUrl: img('hiit.jpg'), imageAlt: 'A HIIT class', eyebrow: 'Classes & training', heading: 'Forty classes a week. Every one coached.', text: 'Pick a class and a time. Members book free; everyone else pays per class or with a pass.', buttonLabel: 'Book a class', link: BOOK, secondLabel: 'Memberships', secondLink: page('memberships') }),
        ]),
        classes(3),
        shared('booking', { heading: 'Book online', intro: 'Choose a class or a coach, then a time. Cancel free up to two hours before.', layout: 'grid', showPrice: true, showDuration: true, buttonLabel: 'Book' }),
        faq,
        cta(),
      ],
    },
    {
      slug: 'memberships', title: 'Memberships', seoTitle: 'Memberships and passes', seoDescription: 'Monthly membership, class passes and personal training packs at Forge Fitness Club. No lock-in.',
      sections: [
        section('svc.hero', { heading: 'Memberships' }, [
          SLIDE('slide', { imageUrl: img('floor.jpg'), imageAlt: 'The gym floor', eyebrow: 'Memberships', heading: 'One price. Everything included. Cancel any time.', text: 'No joining fee, no lock-in, no surprise charges. Towels and lockers are in.', buttonLabel: 'Book a trial', link: BOOK }),
        ]),
        section('svc.comparison_table', { heading: 'What is included', rows: ['| Forge membership | Class pass | Day pass', 'Open gym | Included | No | Included', 'Classes | All, unlimited | 12 classes | One class', 'Body scan | Monthly, free | No | Once, free', 'Personal training | 10% off | Full price | Full price', 'Lockers, showers, towels | Included | Included | Included', 'Price | Rs 8,000 / month | Rs 12,000 / 12 classes | Rs 800'].join('\n'), note: 'Pay at the desk by cash, card, JazzCash or Easypaisa. Student and corporate rates on request.' }),
        section('svc.pricing', { heading: 'Pick your plan' }, [
          SLIDE('plan', { name: 'Forge membership', text: 'Everything, every day', price: 'Rs 8,000', period: 'per month', features: 'Open gym 06:00 to 23:00\nAll classes\nMonthly body scan\n10% off PT and the shop', buttonLabel: 'Join Forge', link: BOOK, highlighted: true, badge: 'Most popular' }),
          SLIDE('plan', { name: 'Class pass', text: '12 classes', price: 'Rs 12,000', period: 'for 12 classes', features: 'Any class\nValid 60 days\nNo membership needed', buttonLabel: 'Buy a pass', link: BOOK }),
          SLIDE('plan', { name: 'PT 10-pack', text: '10 coached sessions', price: 'Rs 25,000', period: 'for 10 sessions', features: 'Your own programme\nMonthly progress scan\nValid 90 days', buttonLabel: 'Start coaching', link: BOOK }),
        ]),
        shared('faq', { heading: 'Paying and plans', source: 'blocks' }, [
          { type: 'faq_item', settings: { question: 'Is there a joining fee?', answer: 'No. You pay the first month and start the same day.' } },
          { type: 'faq_item', settings: { question: 'Can I freeze my membership?', answer: 'Yes, for up to two months a year, for travel or injury. Ask at the desk or message us.' } },
          { type: 'faq_item', settings: { question: 'Can I share a class pass?', answer: 'A pass is personal, but the PT 10-pack can be split between two people training together.' } },
        ]),
        cta(),
      ],
    },
    {
      slug: 'about', title: 'About', seoTitle: 'About the club', seoDescription: 'Forge Fitness Club is an independent gym in Johar Town, Lahore, open since 2019.',
      sections: [
        shared('image_with_text', { heading: 'Our story' }, [
          { type: 'image_text_pair', settings: { imageUrl: img('pt.jpg'), heading: 'A gym that coaches', body: 'Forge opened in 2019 with one idea: a gym where someone actually teaches you. Every member gets a programme, every class has a coach, and nobody is left guessing at a machine. Today we are 1,200 square metres, two studios, eight coaches and 1,900 members, and we still cap numbers so it never feels crowded.', ctaText: 'Book a trial', ctaLink: BOOK, imagePosition: 'left' } },
        ]),
        team,
        section('svc.spec_highlights', { heading: 'By the numbers' }, [
          SLIDE('spec', { value: '2019', title: 'Open since' }),
          SLIDE('spec', { value: '1,900+', title: 'Members' }),
          SLIDE('spec', { value: '8', title: 'Coaches' }),
          SLIDE('spec', { value: '4.8', title: 'Average rating' }),
        ]),
        showroom,
        cta(),
      ],
    },
    {
      slug: 'contact', title: 'Contact', seoTitle: 'Contact and directions', seoDescription: 'Find Forge Fitness Club in Block G, Johar Town, Lahore. Opening hours, phone, email and a message form.',
      sections: [
        showroom,
        shared('contact_form', { heading: 'Send us a message', intro: 'Corporate rates, student discounts, a freeze request or anything else. We reply within one working day.', buttonLabel: 'Send', successMessage: 'Thank you. We reply within one working day.', showPhone: true }),
        cta('Rather just come in?', 'Book a trial day and we will meet you at the desk.'),
      ],
    },
  ];

  return {
    key: 'gym',
    name: 'Gym',
    description: 'A gym and fitness club: classes and personal training with online booking, three coaches, memberships and passes, a blog and a small supplements shop. Service theme, "Gym" style.',
    store: {
      name: 'Forge Fitness Club',
      slug: 'forge-fitness-club',
      tagline: 'Stronger every week. Starting this one.',
      description: 'An independent gym in Johar Town, Lahore: open gym, 40 coached classes a week, personal training, nutrition coaching, women-only mornings and a no-lock-in monthly membership.',
      currency: 'PKR',
      country: 'PK',
      timezone: 'Asia/Karachi',
      contactEmail: 'hello@forgefitness.demo',
      contactPhone: '+92 42 000 2222',
      logo: img('logo.svg'),
      productTypes: ['services_bookings', 'physical_products'],
    },
    theme: {
      themeDefinitionId: 'theme-08-service',
      theme: {
        bgColor: '#0F1115', textColor: '#F3F4F6', primaryColor: '#F97316', accentColor: '#F97316', mutedColor: null, borderColor: '#262A33', saleColor: '#F87171', starColor: '#FBBF24', successColor: null, headingColor: '#FFFFFF',
        font: 'Inter', headingFont: 'Bebas Neue', headingWeight: 'regular', headingCase: 'uppercase', headingTracking: 'wide', headingScale: 'large',
        buttonStyle: 'solid', buttonRadius: 'small', buttonCase: 'uppercase', inputRadius: 'small', sectionRadius: 'medium', imageRadius: 'medium', productCardRadius: 'medium',
        cardStyle: 'outlined', cardHover: 'lift', cardTag: 'hide', productImageRatio: 'square', sectionSpacing: 'comfortable', containerWidth: 'standard',
        themeSettings: { svcShape: 'square', svcCardStyle: 'outlined', svcDarkColor: '#05070A', svcHighlight: '#F97316', svcHeader: 'standard', svcTopBar: 'show', svcBookButton: 'show', svcBookPosition: 'right', svcFooterCta: 'Start with a free week', svcFooterTone: 'dark', svcMegaStyle: 'columns' },
      },
      header: {
        logoSource: 'store', sticky: true, showSearch: false, showWishlist: false, showAccount: true, showCart: true, showShopMenu: false, includePagesInNav: false, showDefaultBlogLink: false, navAlignment: 'left',
        blocks: [
          { type: 'nav_link', settings: { label: 'Classes', ...page('classes') } },
          { type: 'nav_link', settings: { label: 'Memberships', ...page('memberships') } },
          { type: 'nav_link', settings: { label: 'Coaches', ...page('about') } },
          { type: 'nav_link', settings: { label: 'Shop', linkType: 'search' } },
          { type: 'nav_link', settings: { label: 'Blog', linkType: 'blog' } },
          { type: 'nav_link', settings: { label: 'Contact', ...page('contact') } },
        ],
      },
      footer: {
        showNewsletter: true, newsletterHeading: 'One tip a week', newsletterText: 'A short training or nutrition tip from the coaches every Monday. No offers, no spam.', showDefaultColumns: false,
        blocks: [
          { type: 'footer_column', settings: { heading: 'Train', links: [
            { label: 'Classes', ...page('classes') }, { label: 'Personal training', linkType: 'bookings' }, { label: 'Nutrition coaching', linkType: 'bookings' }, { label: 'Memberships', ...page('memberships') },
          ] } },
          { type: 'footer_column', settings: { heading: 'Club', links: [
            { label: 'Coaches', ...page('about') }, { label: 'Blog', linkType: 'blog' }, { label: 'Shop', linkType: 'search' }, { label: 'Contact', ...page('contact') },
          ] } },
          { type: 'social_link', settings: { platform: 'instagram', url: '' } },
          { type: 'social_link', settings: { platform: 'facebook', url: '' } },
          { type: 'social_link', settings: { platform: 'youtube', url: '' } },
          { type: 'copyright_text', settings: { text: 'Forge Fitness Club. A demo gym built with Solvexo. Photos are AI-generated samples.' } },
        ],
      },
    },
    home,
    pages,
    blog: {
      title: 'Blog',
      posts: [
        {
          slug: 'how-to-start-at-the-gym', title: 'Your first month at the gym: do less than you think', excerpt: 'Three sessions a week, the same simple lifts, and a plan you can keep. That is how people who stay start.', coverImage: img('floor.jpg'), authorName: 'Ali Hassan', tags: ['beginners', 'strength'],
          content: [
            { type: 'paragraph', settings: { text: 'Most people who quit in month two did too much in month one. Sore for a week, missed a few days, lost the habit. The fix is boring: start small enough that you cannot fail.' } },
            { type: 'heading', settings: { text: 'The plan', level: 'h2' } },
            { type: 'list', settings: { style: 'bullet', items: ['Three visits a week, 45 minutes each, same days every week', 'Five lifts: squat, hinge, push, pull, carry. Learn them with a coach', 'Add a little weight each week, not each day', 'Walk 8,000 steps on the other days'] } },
            { type: 'heading', settings: { text: 'What to ignore', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Supplements, fat-burners, two-hour sessions and whatever is trending this week. None of it beats showing up three times a week for twelve weeks.' } },
            { type: 'quote', settings: { text: 'The best programme is the one you are still doing in March.', author: 'Ali Hassan' } },
          ],
        },
        {
          slug: 'eating-for-training-desi-kitchen', title: 'Eating for training from a desi kitchen', excerpt: 'You do not need chicken and broccoli. Daal, roti, dahi and eggs will get you there.', coverImage: img('nutrition.jpg'), authorName: 'Sana Qureshi', tags: ['nutrition', 'meal plans'],
          content: [
            { type: 'paragraph', settings: { text: 'Every meal plan I write starts with what is already cooked at home. A plan you cannot follow at a family dinner is not a plan.' } },
            { type: 'heading', settings: { text: 'Protein first', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Aim for a palm of protein at every meal: eggs, dahi, chicken, fish, daal with rice, chana. Most people who are not losing fat are simply under-eating protein and over-eating oil.' } },
            { type: 'heading', settings: { text: 'The three swaps', level: 'h2' } },
            { type: 'list', settings: { style: 'numbered', items: ['Half the oil in the tarka; nobody notices', 'One roti less, one bowl of salad more', 'Chai with less sugar, not no chai'] } },
            { type: 'paragraph', settings: { text: 'That is it. No cutting carbs, no skipping iftar, no powders. Book a nutrition consultation and we will write the version that fits your kitchen.' } },
          ],
        },
        {
          slug: 'why-boxing-is-the-best-cardio', title: 'Why boxing is the best cardio you are not doing', excerpt: 'An hour on the pads burns more than an hour on the treadmill, and you will actually come back.', coverImage: img('boxing.jpg'), authorName: 'Hamza Sheikh', tags: ['boxing', 'classes'],
          content: [
            { type: 'paragraph', settings: { text: 'Cardio you dread does not get done. Boxing is cardio you look forward to, and the numbers back it up: 600 to 800 calories an hour, plus a core and shoulders that get stronger without a single crunch.' } },
            { type: 'heading', settings: { text: 'What a class looks like', level: 'h2' } },
            { type: 'list', settings: { style: 'bullet', items: ['Ten minutes of skipping and shadow boxing', 'Thirty minutes of pad and bag rounds with a partner', 'Ten minutes of conditioning', 'Ten minutes of stretching, because you will need it'] } },
            { type: 'heading', settings: { text: 'No, you will not get hit', level: 'h2' } },
            { type: 'paragraph', settings: { text: 'Boxing fitness is pads and bags only. No sparring, ever. Gloves and wraps are provided for your first three classes; after that most people buy their own from the shop.' } },
            { type: 'quote', settings: { text: 'Nobody has ever left a boxing class in a worse mood than they came in.', author: 'Hamza Sheikh' } },
          ],
        },
      ],
    },
    services: [
      { name: 'Trial day pass', description: 'A tour, a free class and open-gym access for the day. New members get a free week when they join on the spot.', minutes: 60, price: 800, buffer: 0, image: 'floor.jpg', minNoticeHours: 2 },
      { name: 'Personal training session', description: 'Sixty minutes one-to-one with a certified coach: your plan, every rep watched, progress measured monthly.', minutes: 60, price: 3000, buffer: 10, image: 'pt.jpg', minNoticeHours: 4 },
      { name: 'HIIT class', description: 'Forty-five minutes of coached intervals, scaled for every level.', minutes: 45, price: 1200, buffer: 15, image: 'hiit.jpg', minNoticeHours: 2 },
      { name: 'Boxing fitness class', description: 'Pads, bags and footwork with a coach. No sparring. Gloves provided for your first three classes.', minutes: 60, price: 1500, buffer: 15, image: 'boxing.jpg', minNoticeHours: 2 },
      { name: 'Yoga & mobility class', description: 'Slow, strong flows and stretch sessions in the quiet studio. Good for lifters and beginners alike.', minutes: 60, price: 1000, buffer: 15, image: 'yoga.jpg', minNoticeHours: 2 },
      { name: 'Spin class', description: 'Forty-five minutes on a bike that measures everything, with music and lights.', minutes: 45, price: 1200, buffer: 15, image: 'spin.jpg', minNoticeHours: 2 },
      { name: 'Nutrition consultation', description: 'A meal plan built around what you actually eat, with a check-in every two weeks.', minutes: 45, price: 4000, buffer: 10, image: 'nutrition.jpg', minNoticeHours: 12 },
      { name: 'Body composition assessment', description: 'A scan of muscle, fat and water, and a fifteen-minute chat with a coach about what to do with the numbers.', minutes: 30, price: 1500, buffer: 10, image: 'assessment.jpg', minNoticeHours: 2 },
    ],
    hours: { days: [1, 2, 3, 4, 5, 6], start: '06:00', end: '23:00' },
    packages: [
      { service: 'Personal training session', name: 'PT 10-pack', sessions: 10, price: 25000, validityDays: 90 },
      { service: 'HIIT class', name: 'Class pass (12 classes)', sessions: 12, price: 12000, validityDays: 60 },
      { service: 'Boxing fitness class', name: 'Boxing 8-pack', sessions: 8, price: 10000, validityDays: 60 },
      { service: 'Nutrition consultation', name: 'Nutrition 3-month programme', sessions: 6, price: 18000, validityDays: 100 },
    ],
    providers: [
      { name: 'Ali Hassan', image: 'coach-ali.jpg', services: ['Personal training session', 'HIIT class', 'Body composition assessment', 'Trial day pass'] },
      { name: 'Sana Qureshi', image: 'coach-sana.jpg', services: ['Yoga & mobility class', 'Nutrition consultation', 'Personal training session', 'Body composition assessment'] },
      { name: 'Hamza Sheikh', image: 'coach-hamza.jpg', services: ['Boxing fitness class', 'HIIT class', 'Spin class', 'Personal training session'] },
    ],
    bookingSettings: { allowGuest: true, guestName: 'required', guestPhone: 'required' },
    reviews: [
      { service: 'Personal training session', provider: 'Ali Hassan', customer: 'Usman Tariq', rating: 5, comment: 'Fourteen kilos down in six months. Ali changes the plan every month so it never gets stale.', daysAgo: 6 },
      { service: 'Yoga & mobility class', provider: 'Sana Qureshi', customer: 'Fatima Ahmed', rating: 5, comment: 'The women-only mornings made it easy to start. Sana is patient and the studio is calm.', daysAgo: 13 },
      { service: 'Boxing fitness class', provider: 'Hamza Sheikh', customer: 'Bilal Raza', rating: 5, comment: 'Best hour of my week. Hamza keeps it intense but nobody gets hurt.', daysAgo: 21 },
      { service: 'HIIT class', provider: 'Hamza Sheikh', customer: 'Sara Malik', rating: 4, comment: 'Hard, as promised. The booking app and reminders are a nice touch.', daysAgo: 33 },
      { service: 'Nutrition consultation', provider: 'Sana Qureshi', customer: 'Danish Iqbal', rating: 5, comment: 'A meal plan I can actually eat with my family. Nothing extreme, and it works.', daysAgo: 48 },
      { service: 'Trial day pass', provider: 'Ali Hassan', customer: 'Hira Khan', rating: 5, comment: 'Booked a trial day online, got a tour and a free class, joined the same day. Clean gym, no queues for racks.', daysAgo: 60 },
    ],
    products: [
      { name: 'Forge Whey Protein (1 kg, chocolate)', description: 'Twenty-five grams of protein per scoop, mixes clean in water or milk. Thirty-three servings.', price: 7500, stock: 40, sku: 'FORGE-WHEY1', image: 'whey.jpg' },
      { name: 'Forge Shaker Bottle (700 ml)', description: 'Leak-proof shaker with a steel mixing ball and the club logo. Dishwasher safe.', price: 1200, stock: 120, sku: 'FORGE-SHAKER', image: 'shaker.jpg' },
      { name: 'Resistance Band Set (5 bands)', description: 'Five latex bands from light to extra heavy, with a door anchor and a carry bag. Warm-ups and home days sorted.', price: 2800, stock: 60, sku: 'FORGE-BANDS5', image: 'bands.jpg' },
    ],
    membership: {
      name: 'Forge membership', description: 'Open gym from 06:00 to 23:00, all 40 classes a week, a free body scan every month and 10% off personal training and the shop. Monthly, cancel any time.',
      type: 'recurring', amount: 8000, interval: 'month', benefits: ['Open gym 06:00 to 23:00', 'All classes included', 'Free monthly body scan', '10% off personal training and the shop', 'Lockers, showers and towels'], tier: 1,
    },
  };
};
