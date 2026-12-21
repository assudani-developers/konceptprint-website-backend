// Default storefront content: photos, home-page copy and the policy pages.
// Everything here is only a starting point. It is copied into the database on first run
// and from then on edited in the admin panel (Storefront and Pages).
//
// Photos are from Unsplash (free licence, https://unsplash.com/license) and are stored on
// this server under /uploads/stock. Replace any of them from the admin panel.

import { GIFT_HOME } from './giftCatalog.js';

const S = (f) => `/uploads/stock/${f}.webp`;

export const PRODUCT_IMAGES = {
  'p-std-cards': [S('p-std-cards'), S('p-std-cards-2'), S('p-std-cards-detail'), S('p-std-cards-angle'), S('hero-swatch')],
  'p-velvet-cards': [S('p-velvet-cards'), S('hero-swatch'), S('p-velvet-cards-detail'), S('p-velvet-cards-angle'), S('p-std-cards-2')],
  'p-letterhead': [S('p-letterhead'), S('cat-stationery'), S('p-letterhead-detail'), S('p-letterhead-angle'), S('hero-swatch')],
  'p-envelope': [S('p-envelope'), S('cat-stationery'), S('p-envelope-detail'), S('p-envelope-angle'), S('hero-business')],
  'p-flyer': [S('p-flyer'), S('p-flyer-2'), S('p-flyer-detail'), S('p-flyer-angle'), S('cat-marketing')],
  'p-brochure': [S('p-brochure'), S('p-brochure-2'), S('p-brochure-detail'), S('p-brochure-angle'), S('cat-marketing')],
  'p-poster': [S('p-poster'), S('cat-marketing'), S('p-poster-detail'), S('p-poster-angle'), S('hero-press')],
  'p-diecut': [S('p-diecut'), S('hero-swatch'), S('p-diecut-detail'), S('p-diecut-angle'), S('p-labels')],
  'p-labels': [S('p-labels'), S('p-diecut'), S('p-labels-detail'), S('p-labels-angle'), S('hero-swatch')],
  'p-tshirt': [S('p-tshirt'), S('p-tshirt-2'), S('p-tshirt-detail'), S('p-tshirt-angle'), S('hero-squeegee')],
  'p-polo': [S('p-polo'), S('p-polo-2'), S('p-polo-detail'), S('p-polo-angle'), S('cat-apparel')],
  'p-hoodie': [S('p-hoodie'), S('cat-apparel'), S('p-hoodie-detail'), S('p-hoodie-angle'), S('hero-press')],
  'p-cap': [S('p-cap'), S('cat-apparel'), S('p-cap-detail'), S('p-cap-angle'), S('hero-squeegee')],
  'p-mug': [S('p-mug'), S('hero-studio'), S('p-mug-detail'), S('p-mug-angle'), S('hero-auth')],
  'p-bottle': [S('p-bottle'), S('hero-business'), S('p-bottle-detail'), S('p-bottle-angle'), S('hero-studio')],
  'p-diary': [S('p-diary'), S('hero-business'), S('p-diary-detail'), S('p-diary-angle'), S('cat-stationery')],
  'p-pen': [S('p-pen'), S('hero-business'), S('p-pen-detail'), S('p-pen-angle'), S('cat-stationery')],
  'p-kit': [S('p-kit'), S('hero-auth'), S('p-kit-detail'), S('p-kit-angle'), S('hero-business')],
  'p-standee': [S('p-standee'), S('cat-marketing'), S('p-standee-detail'), S('p-standee-angle'), S('hero-reseller')],
  'p-flex': [S('p-flex'), S('hero-reseller'), S('p-flex-detail'), S('p-flex-angle'), S('cat-marketing')],
  'p-mailer': [S('p-mailer'), S('hero-auth'), S('p-mailer-detail'), S('p-mailer-angle'), S('hero-studio')],
  'p-bag': [S('p-bag'), S('hero-auth'), S('p-bag-detail'), S('p-bag-angle'), S('p-mailer')],
  'p-idcard': [S('p-idcard'), S('p-lanyard'), S('p-idcard-detail'), S('p-idcard-angle'), S('hero-business')],
  'p-lanyard': [S('p-lanyard'), S('p-idcard'), S('p-lanyard-detail'), S('p-lanyard-angle'), S('hero-business')],
};

export const CATEGORY_IMAGES = {
  'cat-cards': S('p-std-cards'),
  'cat-stationery': S('cat-stationery'),
  'cat-marketing': S('cat-marketing'),
  'cat-stickers': S('p-diecut'),
  'cat-apparel': S('cat-apparel'),
  'cat-drinkware': S('p-mug'),
  'cat-gifts': S('p-kit'),
  'cat-signs': S('p-flex'),
  'cat-packaging': S('p-mailer'),
  'cat-id': S('p-lanyard'),
};

export const HOME = {
  heroTitle: 'Print that feels as good as it looks.',
  heroText: 'Business cards, packaging, apparel and corporate gifts, printed in-house and checked by a person before anything goes to press. Order one piece or ten thousand.',
  heroImage: S('hero-press'),
  heroImageAlt: 'A screen-printing press laying ink on a garment',
  heroCaption: 'Screen printing at the Koncept studio',
  heroPrimaryLabel: 'Browse products',
  heroPrimaryHref: '/products',
  heroSecondaryLabel: 'Get a bulk quote',
  heroSecondaryHref: '/business#quote',
  categoriesTitle: 'Shop by category',
  categoriesText: 'Every product is priced by quantity, so the more you print the less each piece costs.',
  featuredTitle: 'Most ordered',
  featuredText: 'The products our customers come back for.',
  stepsTitle: 'How an order works',
  steps: [
    { title: 'Choose and configure', text: 'Pick a product, paper or fabric, and quantity. The price updates as you go.' },
    { title: 'Send your artwork', text: 'Upload a print-ready file, or send a logo and a few lines and we lay it out.' },
    { title: 'Approve the proof', text: 'A pre-press operator checks your file and sends a proof. Nothing prints until you approve it.' },
    { title: 'Printed and delivered', text: 'We print, finish and pack in-house, then ship across India with tracking.' },
  ],
  studioTitle: 'A print studio, not a marketplace',
  studioText: 'Your order is printed on our own presses by people who check colour, trim and finish by hand. When something is not right, we reprint it.',
  studioImage: S('hero-squeegee'),
  studioImageAlt: 'Printer pulling a squeegee across a screen',
  studioPoints: [
    'Free pre-press check on every file',
    'GST invoice with your company details',
    'Reprint or refund if we make a mistake',
  ],
  businessTitle: 'For companies, agencies and resellers',
  businessText: 'One quote and one invoice for everything your brand needs: uniforms, welcome kits, event material and client gifts. Business accounts get volume prices and credit terms.',
  businessImage: S('hero-studio'),
  businessImageAlt: 'Printed samples and brand swatches in the studio',
  businessHeroImage: S('hero-business'),
  businessHeroImageAlt: 'Corporate stationery and desk essentials',
  resellerImage: S('hero-reseller'),
  resellerImageAlt: 'Commercial printing presses inside the production studio',
  wholesaleImage: S('hero-wholesale'),
  wholesaleImageAlt: 'Folded blank cotton garments ready for printing',
  authImage: S('hero-auth'),
  authImageAlt: 'Foil-stamped kraft packaging boxes',
  aboutImage: S('hero-studio'),
  aboutImageAlt: 'Print studio desk with swatches and paper samples',
  inquiryTitle: 'Have a larger job in mind?',
  inquiryText: 'Tell us what you need and a print specialist will call you back with options and a price, usually the same working day.',
  ...GIFT_HOME,
};

export const DEFAULT_OFFER_POPUP = {
  offerPopupEnabled: true,
  offerPopupBadge: 'Studio Welcome Offer · Limited Run',
  offerPopupTitle: '10% Off Your First Custom Print Run',
  offerPopupSubtitle: 'Applies across business cards, T-shirts, mugs, welcome kits & packaging with free pre-press artwork check.',
  offerPopupCode: 'WELCOME10',
  offerPopupCtaLabel: 'Shop with 10% off',
  offerPopupCtaHref: '/products',
  offerPopupImage: S('offer-welcome'),
  offerPopupImageAlt: 'Embossed business cards, screen-printed tote bag and studio calipers',
};

export const DEFAULT_OFFERS = [
  {
    id: 'off-welcome',
    active: true,
    badge: '10% OFF FIRST ORDER',
    title: 'Studio Welcome Print Run',
    subtitle: 'Min order ₹499 across cards, tees & stationery.',
    code: 'WELCOME10',
    ctaLabel: 'Browse catalogue',
    ctaHref: '/products',
    image: S('offer-welcome'),
    imageAlt: 'Embossed cards and organic printed canvas tote bag',
  },
  {
    id: 'off-corporate',
    active: true,
    badge: 'CORPORATE & KITS',
    title: 'Employee Welcome Kits + 10% Account Rebate',
    subtitle: 'Bottle, diary, pen & rigid mailer assembled for pan-India shipping.',
    code: 'PRINT200',
    ctaLabel: 'Build bulk quote',
    ctaHref: '/business#quote',
    image: S('offer-corporate'),
    imageAlt: 'Corporate employee welcome kit gift box',
  },
  {
    id: 'off-bulk',
    active: true,
    badge: 'FREE PAN-INDIA SHIPPING',
    title: 'Heavyweight 240 GSM Apparel & Swatches',
    subtitle: 'Screen print, embroidery or blank wholesale with instant slab drops.',
    code: 'FREESHIP',
    ctaLabel: 'Shop apparel & blank',
    ctaHref: '/category/apparel',
    image: S('offer-bulk'),
    imageAlt: 'Folded heavyweight cotton t-shirts and hoodies with fabric swatches',
  },
];

export const DEFAULT_SEO = {
  title: 'Koncept Print — Custom Printing, Corporate Merch & Packaging in India',
  description: 'In-house screen printing, DTF apparel, velvet business cards, corporate welcome kits, and custom packaging from Jodhpur, Rajasthan. 1 pc to 10,000+ bulk with free pre-press proof & GST invoice.',
  keywords: 'custom printing India, custom t-shirts Jodhpur, corporate welcome kits India, velvet business cards, printed mugs bulk, wholesale blank t-shirts, branded packaging boxes',
  ogImage: S('offer-welcome'),
  geoRegion: 'IN-RJ',
  geoPlacename: 'Jodhpur, Rajasthan, India',
  geoPosition: '26.2389;73.0243',
  llmsSummary: 'Koncept Print is an in-house commercial printing and branded merchandise studio in Jodhpur, Rajasthan, India serving retail buyers (from 1 piece), corporate procurement teams (bulk quotes + GST credit), and print resellers nationwide.',
};

export const LEGAL = {
  legalName: 'Koncept Print',
  grievanceName: '',
  grievanceEmail: 'konceptprinters@gmail.com',
  grievancePhone: '',
  policyUpdated: '2026-12-14',
};

// Page bodies use a small, safe text format:
//   ## Heading        - list item        **bold**        [link text](/path)
// and placeholders filled from Settings: {{storeName}} {{legalName}} {{email}} {{phone}}
// {{address}} {{gstin}} {{grievanceName}} {{grievanceEmail}} {{grievancePhone}} {{updated}}
const page = (slug, title, group, summary, body) => ({ id: `pg-${slug}`, slug, title, group, summary, body: body.trim(), published: true, showInFooter: true });

export const PAGES = [
  page('about', 'About us', 'company', 'Who we are and how we work.', `
{{storeName}} is a print studio that makes business stationery, marketing material, packaging, apparel and corporate gifts for individuals, companies and resellers across India.

## What we do
We print business cards, letterheads, flyers, brochures, posters, stickers and labels, garments, drinkware, packaging, signage and ID cards. Every file goes through a pre-press check, and you approve a proof before anything is printed.

## Who we work with
- Individuals ordering a single gift or a small run
- Startups and companies ordering uniforms, welcome kits and event material
- Agencies and resellers who sell print to their own clients, at trade prices

## How we work
- Clear quantity pricing on every product, with no hidden setup charges
- A real person checks every file and sends a proof
- GST invoices and delivery across India

Write to {{email}} or call {{phone}} and we will help you plan your order.
`),

  page('privacy-policy', 'Privacy policy', 'legal', 'What personal data we collect, why, and your rights over it.', `
This policy explains how {{legalName}} ("we", "us") collects, uses and protects your personal data when you use this website, our apps or our services. It is published under the Information Technology Act, 2000, the Information Technology (Reasonable Security Practices and Procedures and Sensitive Personal Data or Information) Rules, 2011 and the Digital Personal Data Protection Act, 2023.

## Data we collect
- **Account and contact details:** name, email address, phone number, company name and GSTIN.
- **Order details:** delivery and billing addresses, the products you order, and the artwork, logos, text and voice notes you send us for printing.
- **Payment details:** payments are handled through verified payment gateways (PhonePe) or bank/UPI. We receive only the transaction reference and status—never your card number, UPI PIN or banking credentials.
- **Device & guest sync data:** anonymous browser device identifier used strictly to retain your wishlist, cart and checkout drafts across visits until you sign in.
- **Messages:** what you write to us through forms, email, phone or WhatsApp.

## Why we use it
- To process, print, deliver and support your orders, and to issue GST invoices
- To send order updates, proofs and payment receipts
- To respond to enquiries and quotation requests
- To prevent fraud and keep accounts secure
- To meet legal, tax and accounting obligations
- To send offers, only if you have agreed to receive them. You can opt out at any time.

We process your data on the basis of your consent, to perform our contract with you, and to comply with law.

## Your artwork
Files you upload are used only to produce your order. We do not reuse, sell or publish your designs. Production files are kept for up to 12 months so repeat orders can be printed quickly, and then deleted. You may ask us to delete them sooner.

## Who we share it with
We share only what is needed, with:
- Courier and logistics partners, to deliver your order
- Payment gateways and banks, to process payments and refunds
- Email, hosting and messaging providers that run our services for us
- Government authorities, when required by law

We do not sell your personal data.

## How long we keep it
Order and invoice records are kept for at least 8 years as required by Indian tax law. Account data is kept while your account is active. Other data is deleted when it is no longer needed.

## Your rights
You may download your personal data or permanently delete your account directly from your [Account Profile](/account#profile) or visit our [account & data deletion page](/policies/account-deletion). You may also write to {{grievanceEmail}} to access, correct or erase your data, withdraw consent, or complain to the Data Protection Board of India. We reply within 30 days.

## Security
We use encrypted connections (HTTPS), hashed passwords, access controls and regular backups. No system is completely secure, so please keep your password private and tell us at once if you suspect misuse.

## Cookies
We use a small number of cookies and local storage to keep you signed in, remember your cart and understand site usage. Statistics and marketing cookies are used only if you allow them. See our [cookie policy](/policies/cookie-policy).

## Children
Our services are not meant for children under 18. We do not knowingly collect their data.

## Changes
We may update this policy. The date at the top shows when it last changed.

## Contact
Grievance officer: {{grievanceName}}, {{grievanceEmail}}, {{grievancePhone}}. Address: {{address}}.
`),

  page('terms-and-conditions', 'Terms and conditions', 'legal', 'The rules for using this website and buying from us.', `
These terms apply to every order placed with {{legalName}} through this website, our apps, WhatsApp, email or in person. By placing an order you agree to them.

## About us
{{legalName}}, {{address}}. GSTIN: {{gstin}}. Email: {{email}}. Phone: {{phone}}.

## Accounts
You are responsible for the accuracy of the details you give us and for keeping your password private. Business and reseller accounts are approved at our discretion, and trade prices may be withdrawn if an account is misused.

## Prices and payment
- Prices are in Indian rupees. Product prices exclude GST unless shown otherwise. GST is added at checkout.
- Prices depend on quantity and options. The price confirmed at checkout is the price you pay.
- We may correct obvious pricing errors. If we do, we will contact you before printing and you may cancel for a full refund.
- Payment is taken online through our payment partner, by UPI or bank transfer, or as cash on delivery where offered. Some orders need full or part payment before printing starts.

## Artwork and proofs
- You confirm that you own, or have permission to use, every logo, image, font and text you send us. See our [artwork and intellectual property policy](/policies/artwork-ip-policy).
- We check files for print problems, but we are not responsible for spelling, grammar, layout or content errors that you approve on the proof.
- Colours on screen differ from colours on paper and fabric. Small variations in colour, cut position and finish between runs are normal in printing and are not defects.
- Quantities may vary by up to 3% on large print runs.

## Production and delivery
Production starts after artwork approval and payment (where required). Turnaround times are estimates, in working days. Delivery is covered in our [shipping policy](/policies/shipping-policy).

## Cancellations, returns and refunds
Custom-printed products are made to order. Our [refund and cancellation policy](/policies/refund-cancellation-policy) explains when you can cancel and how we handle misprints or damage.

## Liability
Our total liability for any order is limited to the amount you paid for that order. We are not liable for indirect losses such as lost profit or missed events, or for delays caused by events beyond our control (natural disasters, strikes, courier disruptions, government action).

## Use of this website
Do not misuse the site, attempt to access other accounts, or upload unlawful content. Content on this site is our property or used with permission.

## Governing law
These terms are governed by the laws of India. Courts at our registered place of business have jurisdiction.

## Contact and grievances
See our [grievance redressal policy](/policies/grievance-redressal).
`),

  page('refund-cancellation-policy', 'Refund and cancellation policy', 'legal', 'When you can cancel, and how we fix printing errors.', `
Because almost everything we make is printed to your design, these rules are different from a normal shop. Please read them before ordering.

## Cancelling an order
- **Before you approve the proof:** cancel at any time for a full refund.
- **After proof approval, before printing:** cancel for a refund minus any design or plate charges already incurred.
- **Once printing has started:** the order cannot be cancelled.
- **Blank (unprinted) wholesale stock:** cancel any time before dispatch for a full refund.

To cancel, write to {{email}} or call {{phone}} with your order number.

## Misprints, damage and wrong items
If your order arrives damaged, misprinted by us, or different from the approved proof, tell us within 7 days of delivery with your order number and clear photos of the problem and the packaging. We will reprint the affected items free of charge, or refund them if you prefer.

## What we cannot accept
- Errors in content you approved on the proof (spelling, numbers, layout)
- Small colour differences between screen and print, or between print runs
- Change of mind on custom-printed products
- Products that have been used or washed incorrectly

## Blank wholesale returns
Unused blank products in their original packaging may be returned within 7 days of delivery. Return shipping is paid by the customer unless the item is defective.

## How refunds are paid
Approved refunds are made to the original payment method within 5 to 7 working days. Cash on delivery orders are refunded by UPI or bank transfer. Any cash on delivery fee is not refundable.
`),

  page('shipping-policy', 'Shipping and delivery policy', 'legal', 'Where we ship, how long it takes and what it costs.', `
## Where we ship
We deliver to serviceable pin codes across India through trusted courier partners. We do not ship outside India at present.

## When your order ships
Production starts after you approve the proof and, where required, make payment. Each product page shows its usual production time in working days. Blank wholesale stock usually ships in 1 to 2 working days.

## Delivery time
After dispatch, delivery usually takes 2 to 3 working days within our home state and 4 to 7 working days elsewhere. Remote areas can take longer.

## Charges
Shipping charges, and the order value above which shipping is free, are shown in the cart before you pay. Large or heavy orders such as signage may carry an extra freight charge, which we confirm before printing.

## Tracking
You get a tracking link by email or WhatsApp when your order is dispatched. You can also [track your order](/track) on this site.

## Problems on delivery
Please check the package before accepting it. If the box is damaged or open, note it on the delivery receipt and send us photos within 48 hours. If a parcel is lost in transit, we reprint and resend it at no cost.

## Wrong address
Check your delivery address at checkout. If an order is returned because the address was wrong or nobody was available, the reshipping cost is payable by the customer.
`),

  page('cookie-policy', 'Cookie policy', 'legal', 'The small files this site stores on your device.', `
This site uses cookies and similar storage on your device.

## What we use
- **Essential:** to keep you signed in, remember your cart and keep checkout secure. The site does not work properly without these.
- **Preferences:** to remember choices such as a logo you are previewing. These stay in your browser.
- **Our own visit counter:** counts visits and pages so we can improve the site. It uses no cookies and does not identify you.
- **Statistics (only with your permission):** Google Analytics cookies that show us how people use the site.
- **Marketing (only with your permission):** Meta (Facebook and Instagram) cookies that measure our ads. If you allow this, we may also share your order details with Meta in protected (hashed) form.

Statistics and marketing cookies stay off until you allow them. We do not sell browsing data.

## Managing cookies
Choose **Cookie settings** at the bottom of any page to change your choice at any time. You can also clear or block cookies in your browser settings. Blocking essential storage will sign you out and empty your cart.

## Questions
Write to {{email}}.
`),

  page('disclaimer', 'Disclaimer', 'legal', 'Limits on the information shown on this site.', `
Product photos on this site show typical results and may include props or styling that are not part of the product. Printed colours, textures and finishes will differ slightly from what you see on screen.

Live previews and mock-ups are a guide to placement only. The approved proof is the final reference for your order.

Prices, offers and delivery estimates can change without notice. The price confirmed at checkout applies to your order.

Links to other websites are provided for convenience. We are not responsible for their content.
`),

  page('artwork-ip-policy', 'Artwork and intellectual property policy', 'legal', 'Who owns the designs, and what we will not print.', `
## Your designs stay yours
You keep all rights in the artwork, logos and text you send us. We use them only to produce your order, and we never sell or publish them without your written permission.

## Your responsibility
By uploading or sending artwork, you confirm that you own it or have permission to reproduce it. You agree to compensate us for any claim that arises from printing material you supplied.

## What we will not print
We may refuse or cancel an order, with a full refund, if the content:
- Uses trademarks, characters or copyrighted work without permission
- Is defamatory, obscene, hateful or promotes violence
- Breaks any Indian law

## Designs we create for you
When our designers create artwork for your order, you may use it freely once the order is paid. Editable source files can be supplied on request and may carry a fee.

## Reporting misuse
If you believe something we printed uses your intellectual property without permission, write to {{grievanceEmail}} with details and we will investigate.
`),

  page('grievance-redressal', 'Grievance redressal', 'legal', 'How to raise a complaint and who handles it.', `
In line with the Consumer Protection (E-Commerce) Rules, 2020 and the Information Technology Rules, we have appointed a grievance officer.

## Grievance officer
- Name: {{grievanceName}}
- Email: {{grievanceEmail}}
- Phone: {{grievancePhone}}
- Address: {{address}}

## How to raise a complaint
Email the grievance officer with your name, phone number, order number (if any) and a description of the problem. Attach photos where relevant.

## What happens next
- We acknowledge your complaint within 48 hours.
- We resolve it within one month of receiving it, and usually much sooner.

## Seller details
{{legalName}}, {{address}}. GSTIN: {{gstin}}.

If you are not satisfied with our response, you may approach the National Consumer Helpline (1915 or consumerhelpline.gov.in) or the consumer commission with jurisdiction.
`),

  page('data-safety', 'Data safety & security', 'legal', 'How we encrypt, store and limit access to your personal and artwork data.', `
This disclosure explains how {{legalName}} protects user data across our storefront and backend APIs in compliance with the Information Technology Act and India's Digital Personal Data Protection Act, 2023.

## Encryption & security in transit
- All storefront, checkout and account traffic is encrypted via HTTPS/TLS.
- Account passwords are stored using salted bcrypt hashes and never transmitted back to browsers.
- Webhook signatures (PhonePe, Shiprocket, Meta) are cryptographically verified before processing.

## Permissions & uploads
- Artwork, audio notes and custom logo files are uploaded only when explicitly chosen by you during customization or inquiry.
- Files are transmitted cleanly over HTTPS and processed strictly for order proofing and production.

## Data portability & erasure
- You can export a copy of your profile & order records or delete your account anytime from [My Account](/account#profile).
- For assistance, write to {{grievanceEmail}}.
`),

  page('account-deletion', 'Account & data deletion', 'legal', 'How to export your data or permanently delete your storefront account.', `
You may export your personal data or delete your {{legalName}} customer account at any time.

## Option 1: Self-serve inside your Account
- Sign in to [My Account](/account#profile) and open the **Profile** tab.
- Click **Download my data** to export a JSON copy of your profile and orders, or click **Delete account** to permanently delete your profile, saved addresses, wishlist and active sessions.

## Option 2: Email request
Send an email from your registered email address to {{grievanceEmail}} with the subject **Delete My Account**. Our privacy team verifies and processes the request within 7 working days.

## What is removed vs legally retained
- **Deleted or anonymized immediately:** your name, email address, phone number, Login ID, saved addresses, wishlist, saved cart drafts and active authentication tokens.
- **Retained only under statutory law:** issued GST tax invoices and payment settlement records required under Indian tax & accounting law (up to 8 years), disconnected from active login or marketing.
`),
];
