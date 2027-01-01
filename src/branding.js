import { escapeHtml } from './utils.js';

// Turns the optional BRANDING setting into the look of the payment page.
//
// `appearance` and `fonts` use Stripe's own format and are passed on to its card
// fields. The rest of the page is ours, so it reuses the same colours and fonts,
// but only from values that match a strict pattern: nothing in BRANDING can add
// markup, CSS rules or scripts to the page. Whatever is invalid is left out and
// reported in `problems`; it never stops a payment.

const MAX_LENGTH = 20000;
const MAX_FONTS = 8;
const GOOGLE_FONTS = 'https://fonts.googleapis.com';

const THEMES = {
  stripe: { page: '#ffffff', card: '#ffffff', text: '#30313d', border: '#dee2e6', primary: '#0570de' },
  flat: { page: '#ffffff', card: '#ffffff', text: '#30313d', border: '#ffffff', primary: '#0570de' },
  night: { page: '#1a1b25', card: '#23242f', text: '#ffffff', border: '#424353', primary: '#85d996' },
};

// Used when BRANDING is not set.
const DEFAULT_STYLE = {
  pageBackground: '#ffffff', cardBackground: '#ffffff', border: '#dee2e6', text: '#212529',
  headerBackground: '#0d6efd', headerText: '#ffffff', buttonBackground: '#198754', buttonText: '#ffffff',
  focus: '#0d6efd', radius: '6px', buttonRadius: '6px', fontSize: '16px', fontFamily: 'system-ui, sans-serif',
};
const DEFAULTS = {
  businessName: '', logoUrl: '', supportUrl: '', buttonText: 'Pay now',
  style: DEFAULT_STYLE, appearance: undefined, fonts: [],
};

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isColor = (value) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);
const isSize = (value) => /^(0|\d{1,3}(\.\d{1,3})?(px|rem|em))$/.test(value);
// Every name is either quoted or made of plain words, so a value can't end the CSS declaration.
const isFontFamily = (value) => value.length <= 200
  && value.split(',').every((name) => /^\s*("[\w -]+"|'[\w -]+'|[\w-]+( [\w-]+)*)\s*$/.test(name));

// An https URL that is safe in HTML, in CSS url() and as a CSP source. Otherwise null.
function parseUrl(value) {
  if (typeof value !== 'string' || value.length > 1000) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || !/^[a-z0-9.-]+$/.test(url.hostname)) return null;
  // `;` and `,` separate CSP directives. Only the path is used there, so they are fine in the query.
  return /[\s'"()\\<>*]/.test(url.href) || /[;,]/.test(url.pathname) ? null : url;
}

function luminance(color) {
  const hex = color.length === 4 ? [...color.slice(1)].map((c) => c + c).join('') : color.slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// WCAG contrast ratio, from 1 to 21. Normal text needs at least 4.5.
export function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

// Whenever white is below 4.5, black is above it, so the result is always readable.
const readableOn = (background) => (contrast('#ffffff', background) >= 4.5 ? '#ffffff' : '#000000');

// Returns the font, or a description of what is wrong with it.
function parseFont(font) {
  if (!isObject(font)) return 'must be an object';
  if (font.cssSrc !== undefined) {
    const url = parseUrl(font.cssSrc);
    if (!url) return 'cssSrc must be a plain https URL';
    // A stylesheet can restyle the whole payment page, so it must not be able to change unnoticed: the browser
    // refuses it if it no longer matches the hash. Google Fonts can't have one, as it varies the CSS per browser.
    if (url.origin === GOOGLE_FONTS && /^\/css2?$/.test(url.pathname)) return { cssSrc: url.href };
    if (typeof font.integrity !== 'string' || !/^sha(256|384|512)-[A-Za-z0-9+/]{43,88}={0,2}$/.test(font.integrity)) {
      return 'this stylesheet needs an "integrity" hash';
    }
    return { cssSrc: url.href, integrity: font.integrity };
  }
  const url = parseUrl(typeof font.src === 'string' ? font.src.match(/^url\((["']?)(.+)\1\)$/)?.[2] : null);
  const { family, weight = 'normal', style = 'normal' } = font;
  if (!url || typeof family !== 'string' || !/^[\w -]{1,60}$/.test(family)
    || !/^(normal|bold|\d{3}( \d{3})?)$/.test(weight) || !/^(normal|italic|oblique)$/.test(style)) {
    return 'must have a cssSrc, or a family with src "url(https://...)"';
  }
  return { family, src: `url(${url.href})`, weight, style, display: 'swap' };
}

export function parseBranding(raw) {
  if (!raw) return { branding: DEFAULTS, problems: [] };
  const problems = [];
  let input = null;
  try {
    if (raw.length <= MAX_LENGTH) input = JSON.parse(raw);
  } catch {
    // Reported below.
  }
  if (!isObject(input)) {
    return { branding: DEFAULTS, problems: [`BRANDING must be a JSON object of at most ${MAX_LENGTH} characters`] };
  }

  const known = ['businessName', 'logoUrl', 'supportUrl', 'buttonText', 'pageBackground', 'cardBackground',
    'headerBackground', 'appearance', 'fonts'];
  for (const name of Object.keys(input)) {
    if (!known.includes(name)) problems.push(`${name.slice(0, 40)}: unknown setting`);
  }

  // Returns source[name] if it is a string that passes the check, and otherwise the fallback.
  const pick = (source, name, isValid, hint, fallback) => {
    const value = source[name];
    if (value === undefined) return fallback;
    if (typeof value === 'string' && isValid(value)) return value;
    problems.push(`${name}: must be ${hint}`);
    return fallback;
  };
  const COLOR = 'a hex colour such as #5b21b6';
  const SIZE = 'a size such as 8px';

  const businessName = pick(input, 'businessName', (v) => v.trim() && v.length <= 60, 'text of 1 to 60 characters', '');
  const buttonText = pick(input, 'buttonText', (v) => v.trim() && v.length <= 40, 'text of 1 to 40 characters', 'Pay now');
  const logoUrl = pick(input, 'logoUrl', parseUrl, 'a plain https URL', '');
  const supportUrl = pick(input, 'supportUrl',
    (v) => parseUrl(v) || /^mailto:[\w.+-]+@[\w.-]+$/.test(v), 'an https URL or a mailto: address', '');

  let appearance = {};
  if (isObject(input.appearance)) appearance = { ...input.appearance };
  else if (input.appearance !== undefined) problems.push('appearance: must be an object');
  for (const name of ['variables', 'rules']) {
    if (appearance[name] !== undefined && !isObject(appearance[name])) {
      problems.push(`appearance.${name}: must be an object`);
      delete appearance[name];
    }
  }
  for (const [name, allowed] of Object.entries({
    theme: Object.keys(THEMES), inputs: ['spaced', 'condensed'], labels: ['auto', 'above', 'floating'],
  })) {
    if (appearance[name] !== undefined && !allowed.includes(appearance[name])) {
      problems.push(`appearance.${name}: must be ${allowed.join(', ')}`);
      delete appearance[name];
    }
  }

  // Stripe checks these only once its frame has loaded, too late for the page to
  // fall back. The types are checked here; Stripe ignores unknown names and selectors.
  const keepValid = (path, source, isValid, hint) => Object.fromEntries(Object.entries(source).filter(([name, value]) => {
    if (isValid(value)) return true;
    problems.push(`${path}.${name.slice(0, 40)}: must be ${hint}`);
    return false;
  }));
  const isText = (value) => typeof value === 'string';
  if (appearance.variables) appearance.variables = keepValid('appearance.variables', appearance.variables, isText, 'text');
  if (appearance.rules) {
    appearance.rules = keepValid('appearance.rules', appearance.rules,
      (rule) => isObject(rule) && Object.values(rule).every(isText), 'an object with text values');
  }

  const theme = THEMES[appearance.theme ?? 'stripe'];
  const variables = appearance.variables ?? {};
  const primary = pick(variables, 'colorPrimary', isColor, COLOR, theme.primary);
  const text = pick(variables, 'colorText', isColor, COLOR, theme.text);
  const pageBackground = pick(input, 'pageBackground', isColor, COLOR, theme.page);
  const cardBackground = pick(input, 'cardBackground', isColor, COLOR, theme.card);
  const headerBackground = pick(input, 'headerBackground', isColor, COLOR, primary);
  const buttonBackground = pick(variables, 'buttonColorBackground', isColor, COLOR, primary);
  const radius = pick(variables, 'borderRadius', isSize, SIZE, '6px');
  const style = {
    pageBackground,
    cardBackground,
    border: theme.border,
    text,
    headerBackground,
    headerText: readableOn(headerBackground),
    buttonBackground,
    buttonText: pick(variables, 'buttonColorText', isColor, COLOR, readableOn(buttonBackground)),
    focus: primary,
    radius,
    buttonRadius: pick(variables, 'buttonBorderRadius', isSize, SIZE, radius),
    fontSize: pick(variables, 'fontSizeBase', isSize, SIZE, '16px'),
    fontFamily: pick(variables, 'fontFamily', isFontFamily, 'a list of font names', 'system-ui, sans-serif'),
  };
  if (contrast(style.text, cardBackground) < 4.5) problems.push('colorText: hard to read on cardBackground');
  if (contrast(style.buttonText, buttonBackground) < 4.5) problems.push('buttonColorText: hard to read on the button');

  let fonts = [];
  if (Array.isArray(input.fonts)) {
    fonts = input.fonts.slice(0, MAX_FONTS).map(parseFont);
    fonts.forEach((font, i) => {
      if (typeof font === 'string') problems.push(`fonts[${i}]: ${font}`);
    });
    if (input.fonts.length > MAX_FONTS) problems.push(`fonts: only the first ${MAX_FONTS} are used`);
    fonts = fonts.filter(isObject);
  } else if (input.fonts !== undefined) {
    problems.push('fonts: must be a list');
  }

  return {
    branding: {
      businessName,
      buttonText,
      logoUrl: logoUrl && parseUrl(logoUrl).href,
      supportUrl,
      style,
      // The resolved colours keep Stripe's fields in step with our part of the page.
      appearance: { ...appearance, variables: { ...variables, colorPrimary: primary, colorText: text } },
      fonts,
    },
    problems,
  };
}

export function pageCss({ style: s, fonts }) {
  const faces = fonts.filter((f) => f.src).map((f) => `
  @font-face { font-family: "${f.family}"; src: ${f.src}; font-weight: ${f.weight}; font-style: ${f.style}; font-display: ${f.display}; }`);
  return `${faces.join('')}
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: ${s.pageBackground}; color: ${s.text}; font-size: ${s.fontSize}; line-height: 1.5; font-family: ${s.fontFamily}; }
  .card { max-width: 640px; margin: 0 auto; background: ${s.cardBackground}; border: 1px solid ${s.border}; border-radius: ${s.radius}; overflow: hidden; }
  header { padding: 16px; background: ${s.headerBackground}; color: ${s.headerText}; }
  h1 { margin: 0; font-size: 1.25em; }
  header p { margin: 0; }
  header img { display: block; max-width: 100%; height: 48px; object-fit: contain; object-position: left; }
  form { padding: 16px; }
  button { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; width: 100%; margin-top: 16px;
    padding: 14px 16px; border: 0; border-radius: ${s.buttonRadius}; background: ${s.buttonBackground}; color: ${s.buttonText}; font: inherit; cursor: pointer; }
  button:focus-visible { outline: 3px solid ${s.focus}; outline-offset: 2px; }
  button:disabled { opacity: .65; cursor: default; }
  footer { max-width: 640px; margin: 16px auto 0; text-align: center; }
  footer a { color: ${readableOn(s.pageBackground)}; }
  #payment-message { margin: 16px 0 0; padding: 12px 16px; border-radius: ${s.radius}; background: #f8d7da; color: #58151c; }
`;
}

export function pageHeader({ businessName, logoUrl }) {
  const secure = 'Pay securely with Stripe';
  if (!businessName && !logoUrl) return `<h1>${secure}</h1>`;
  const name = escapeHtml(businessName);
  return `<h1>${logoUrl ? `<img src="${escapeHtml(logoUrl)}" alt="${name}">` : name}</h1><p>${secure}</p>`;
}

export function pageFooter({ supportUrl }) {
  return supportUrl
    ? `<footer><a href="${escapeHtml(supportUrl)}" target="_blank" rel="noopener noreferrer">Need help?</a></footer>`
    : '';
}

export function fontLinks({ fonts }) {
  return fonts.filter((f) => f.cssSrc).map((f) => {
    const integrity = f.integrity ? ` integrity="${f.integrity}" crossorigin="anonymous"` : '';
    return `<link rel="stylesheet" href="${escapeHtml(f.cssSrc)}"${integrity}>`;
  }).join('');
}

// What the content security policy has to allow for this branding, and nothing else.
export function cspSources({ logoUrl, fonts }) {
  const address = (href) => { const url = new URL(href); return url.origin + url.pathname; };
  const sheets = [...new Set(fonts.filter((f) => f.cssSrc).map((f) => address(f.cssSrc)))];
  // Stylesheets normally refer to font files on their own site. Google keeps them on another one.
  const sheetHosts = sheets.map((href) => new URL(href).origin)
    .map((origin) => (origin === GOOGLE_FONTS ? 'https://fonts.gstatic.com' : origin));
  const files = fonts.filter((f) => f.src).map((f) => address(f.src.slice(4, -1)));
  return {
    img: logoUrl ? [address(logoUrl)] : [],
    style: sheets,
    // Stripe.js reads the stylesheet itself to apply the font to its fields.
    connect: sheets,
    font: [...new Set([...files, ...sheetHosts])],
  };
}
