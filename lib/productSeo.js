// Search-engine text for one product, written from that product's own facts (name, colours, sizes, price…).
// Boxes the owner filled in always win. Empty boxes are written fresh each time, so a new price or
// colour reaches Google without anyone editing the text.
const clean = (t) => String(t || '').replace(/<[^>]+>/g, ' ').replace(/[#*_>\[\]`]+/g, ' ').replace(/\s+/g, ' ').trim();
const cut = (t, n) => (t.length <= n ? t : `${t.slice(0, n - 1).replace(/\s+\S*$/, '').replace(/[,;:.\-–\s]+$/, '')}…`);
const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const listed = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);
const PLACEHOLDER = /\b(lorem ipsum|nulla sit amet|consectetur adipiscing|dolor sit amet)\b/i;

export const TITLE_MAX = 60;
export const DESCRIPTION_MAX = 160;

const colourOption = (p) => (p.options || []).find((o) => /colou?r/i.test(o.name));

export function autoSeo(p, { category = '', from = 0, minQty = 1 } = {}) {
  const name = clean(p.name);
  // "Retro Unisex T-Shirt – Vintage Tee": people search for the part before the dash.
  const head = name.split(/\s+[–—|]\s+|\s+-\s+|:\s+/)[0];
  const core = head.split(' ').length > 1 ? head : name;
  const colours = (colourOption(p)?.values || []).map((v) => v.label).filter(Boolean);
  const sizes = (p.sizes?.length ? p.sizes : (p.options || []).find((o) => /^size/i.test(o.name))?.values?.map((v) => v.label) || []).filter(Boolean);
  const fields = p.customFields || [];
  const photo = fields.some((f) => f.type === 'file');
  const words = fields.some((f) => ['text', 'textarea'].includes(f.type));
  const personal = photo || words;
  const already = /custom|personali[sz]ed|photo|printed/i.test(name);
  const price = from > 0 ? rupees(from) : '';

  const lead = personal && !already ? 'Personalised ' : '';
  const titles = [
    price && colours.length > 2 && `${lead}${name} in ${colours.length} Colours from ${price}`,
    price && `${lead}${name} from ${price}`,
    price && `${name} from ${price}`,
    `${lead}${name}`,
    name.length <= TITLE_MAX && name,
    price && `${lead}${core} from ${price}`,
    core,
  ].filter(Boolean);
  const title = titles.find((t) => t.length <= TITLE_MAX) || cut(core, TITLE_MAX);

  const own = [p.short, p.description].map(clean).find((t) => t && !PLACEHOLDER.test(t)) || `${name}${category ? ` from our ${category} range` : ''}`;
  const first = cut((own.match(/^.{20,}?[.!?](?=\s|$)/) || [own])[0], 95).replace(/[.!]$/, '');
  const unit = p.unitLabel || 'pcs';
  const facts = [
    photo && words ? 'Add your name and photo' : photo ? 'Add your own photo' : words ? 'Add your name or message' : p.corporate ? 'Add your company logo' : '',
    colours.length > 1 ? (listed(colours).length <= 45 ? `In ${listed(colours)}` : `In ${colours.length} colours`) : '',
    price ? `From ${price}${minQty > 1 ? `, minimum ${minQty} ${unit}` : ''}` : '',
    sizes.length > 1 ? `Sizes ${sizes[0]} to ${sizes.at(-1)}` : '',
    'Delivery across India',
    'GST invoice',
  ].filter(Boolean);
  let description = `${first}${/[?…]$/.test(first) ? '' : '.'}`;
  for (const f of facts) if (`${description} ${f}.`.length <= DESCRIPTION_MAX) description += ` ${f}.`;

  const keywords = [...new Set([
    clean(p.focusKeyword), core, name, ...(p.tags || []).map(clean), category && `${clean(category)} online`,
    personal || p.corporate ? `custom ${core}` : `buy ${core} online`,
    ...colours.slice(0, 3).map((c) => `${c} ${core}`), clean(p.brand),
  ].filter(Boolean).map((k) => k.toLowerCase()))].slice(0, 12);

  const alts = Object.fromEntries((p.images || []).map((src, i) => {
    const v = (p.variants || []).find((x) => x.image === src);
    const extra = v ? ` in ${Object.values(v.match || {}).join(', ')}` : i ? `, view ${i + 1}` : '';
    return [src, `${i && !v ? core : name}${extra}`];
  }));

  const faqs = [
    minQty > 0 && { q: `What is the minimum order for ${name}?`, a: minQty > 1 ? `The minimum order is ${minQty} ${unit}.` : 'You can order a single piece.' },
    (p.tiers || []).length > 1 && { q: `Is ${name} cheaper in bulk?`, a: 'Yes. The price per piece goes down as the quantity goes up. Choose a quantity on this page to see your price.' },
    colours.length > 1 && { q: `Which colours does ${name} come in?`, a: `It comes in ${listed(colours)}.` },
    personal && { q: `Can I personalise ${name}?`, a: `Yes. Before adding it to your cart you can fill in: ${listed(fields.map((f) => clean(f.label)).filter(Boolean).slice(0, 5))}.` },
    p.turnaround && { q: `How long does ${name} take to make?`, a: `Production time is ${clean(p.turnaround)}. Delivery time depends on your PIN code and is shown on this page.` },
  ].filter(Boolean);

  return { title, description, keywords, alts, faqs };
}

/** What the website puts on the page: the owner's text first, the automatic text for whatever is empty. */
export function productSeo(p, facts) {
  const auto = autoSeo(p, facts);
  const words = String(p.seoKeywords || '').split(',').map((k) => k.trim()).filter(Boolean);
  return {
    title: clean(p.metaTitle) || auto.title,
    description: clean(p.metaDescription) || auto.description,
    keywords: words.length ? words : auto.keywords,
    alts: (p.images || []).map((src) => clean(p.imageAltText?.[src]) || auto.alts[src]),
    image: p.ogImage || '',
    noindex: !!p.noindex,
  };
}
