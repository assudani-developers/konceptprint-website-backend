// The shop's public address. Links in emails and the way back from PhonePe are built from it.
const LIVE = 'https://konceptprint.com';
// The first address of the site. It no longer opens, so a server still set to it must not send customers there.
const GONE = /^https?:\/\/konceptprint-website-frontend\.vercel\.app\/?$/i;

export function storeUrl() {
  const set = String(process.env.STORE_URL || '').trim();
  return (!set || GONE.test(set) ? LIVE : set).replace(/\/+$/, '');
}
