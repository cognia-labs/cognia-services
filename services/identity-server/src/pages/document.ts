/**
 * The HTML shell every hosted page renders into, and its response headers.
 *
 * Each response carries a fresh nonce: the only script and style that run are
 * the inline ones stamped with it (`script-src 'nonce-…'`). Data reaches the
 * script through a JSON block, never by string-splicing values into code, and
 * every interpolated text is HTML-escaped.
 */

import { PAGE_ICONS, type PageIcon } from "./page-icons"
import { t, type Locale } from "./strings"

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/** JSON for a `<script type="application/json">` block: `<` can never close the tag. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...bytes))
}

// The account surface stays self-contained under the page's nonce-based CSP.
const STYLE = `
:root{color-scheme:light dark;--paper:#eff4ff;--surface:#fff;--ink:#11203c;--muted:#50627f;--hairline:#dee5f1;--hairline-strong:#c6d1e4;--action:#2362c9;--glow:#6bacff38;--grid:#3764ae10}
@media (prefers-color-scheme:dark){:root{--paper:#060e20;--surface:#101c32;--ink:#f0f6ff;--muted:#adbeda;--hairline:#263958;--hairline-strong:#415677;--action:#75deff;--glow:#255bb14a;--grid:#81b5ff0a}}
*{box-sizing:border-box}
body{margin:0;color:var(--ink);font:15px/1.6 ui-sans-serif,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;background:radial-gradient(ellipse at 25% 40%,var(--glow),transparent 60%),radial-gradient(ellipse at 90% 90%,#7c65ff18,transparent 55%),var(--paper)}
.page{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;align-items:center;padding:24px 20px;background:radial-gradient(circle,var(--grid) 1px,transparent 1.4px) 0 0/24px 24px}
.top,.stage,.foot{width:min(1040px,100%)}
.top{display:flex;align-items:center}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;font-size:17px;letter-spacing:-.02em;color:var(--ink);text-decoration:none}
.portrait{border-radius:23%}
.brand small{font-size:13px;font-weight:500;color:var(--muted);padding-left:10px;border-left:1px solid var(--hairline-strong)}
.stage{flex:1;display:grid;grid-template-columns:minmax(0,1fr);place-items:center;padding:36px 0}
.card{position:relative;width:min(440px,100%);background:var(--surface);border:1px solid var(--hairline);border-radius:24px;overflow:hidden;text-align:center;box-shadow:0 2px 6px #06163008,0 28px 90px -32px #071c503b}
.hero,.disc{position:relative;isolation:isolate;display:grid;place-items:center;background:radial-gradient(circle at 5% 17%,#e9fdff 1px,transparent 1.5px) 0 0/113px 139px,radial-gradient(circle at 40% 75%,#66b8ff 1px,transparent 1.5px) 0 0/79px 109px,radial-gradient(ellipse at 50% 90%,#317dbb,#1d4387 38%,#081835 78%)}
.hero{height:196px;overflow:hidden}
.orbit{position:absolute;width:174px;aspect-ratio:1;border:1px solid #89dbff82;border-radius:50%;box-shadow:0 0 0 13px #71caff08,0 0 0 14px #71caff24,0 0 26px #258aff55;transform:rotate(60deg)}
.hero::before,.disc::before{content:"";position:absolute;width:215px;aspect-ratio:1;border-radius:50%;border:1px dashed #81c8ff55}
.disc::before{width:115%}
.orbit::before,.orbit::after{content:"";position:absolute;left:50%;top:-3px;width:6px;height:6px;border-radius:50%;background:white;box-shadow:0 0 7px 2px #59e7ff,0 0 18px 4px #208fff}
.orbit::after{top:auto;bottom:-16px;width:4px;height:4px}
.hero img,.disc img{position:relative;display:block;filter:drop-shadow(0 10px 16px #0415374d)}
.content{padding:28px 36px 32px}
h1{font-size:23px;line-height:1.3;margin:0 0 8px;letter-spacing:-.015em}
p{margin:0 0 18px;color:var(--muted)}ul{margin:0 0 22px;padding:0;list-style:none;text-align:left}
li{display:flex;gap:10px;align-items:baseline;padding:9px 12px;border:1px solid var(--hairline);border-radius:10px;margin:0 0 8px;color:var(--ink);font-size:14px}li::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:var(--action);transform:translateY(-2px)}
.actions+.actions{margin-top:10px}
.actions{display:grid;gap:10px;margin:6px 0 4px}
button,a.button{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:48px;padding:11px 16px;border-radius:12px;border:1px solid var(--hairline-strong);background:var(--surface);color:var(--ink);font:inherit;font-weight:550;text-decoration:none;cursor:pointer;transition:border-color .15s,box-shadow .15s,transform .15s}
button:hover:not(:disabled),a.button:hover{border-color:var(--ink);box-shadow:0 6px 18px -10px rgb(12 17 21 / 35%);transform:translateY(-1px)}
button:focus-visible,a.button:focus-visible{outline:2px solid var(--action);outline-offset:2px}
button.primary,a.button.primary{background:var(--ink);color:var(--paper);border-color:var(--ink)}
button .go{margin-left:auto;color:var(--muted)}button.primary .go{color:inherit}button.provider{justify-content:flex-start}
button:disabled{opacity:.55;cursor:default}
button.provider{position:relative;overflow:hidden;text-align:left}
button.provider::before{pointer-events:none;content:"";position:absolute;inset:0;background:linear-gradient(110deg,var(--glow),transparent 75%);opacity:0}
button.provider:is(:hover,:focus-visible):enabled::before{opacity:.52}
button.provider:is(:hover,:focus-visible):enabled .go{color:var(--action)}
button.provider span,.go{position:relative}
.split button:not(.provider){color:var(--action);border-color:transparent;background:transparent}
.split button:not(.provider):enabled:hover{background:var(--glow)}
.card:has(.actions button:disabled)::before{content:"";position:absolute;z-index:1;top:0;left:0;width:100%;height:3px;background:linear-gradient(90deg,transparent,#469eff,#6eeaff,transparent)}
.card:has(.actions button) .status:not(:empty){display:flex;align-items:center;gap:9px;text-align:left;border-radius:12px;margin-top:18px;padding:12px 14px;background:var(--glow);color:var(--ink)}
.card:has(.actions button) .status:not(:empty)::before{content:"";flex:none;width:8px;height:8px;border-radius:50%;background:var(--action)}
.card:has(.actions button:enabled) .status:not(:empty){background:#f3873217}
.card:has(.actions button:enabled) .status:not(:empty)::before{background:#e88636}
.status{min-height:1.6em;margin-top:10px;color:var(--muted);font-size:13px}.status:empty{min-height:0;margin:0}
.code{font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;padding:8px 10px;border:1px dashed var(--hairline-strong);border-radius:8px;overflow-wrap:anywhere}
.content footer{margin-top:22px;padding-top:16px;border-top:1px solid var(--hairline);font-size:13px;color:var(--muted)}
.foot{display:flex;align-items:center;justify-content:center;gap:8px;font-size:12px;color:var(--muted)}.foot a{display:inline-flex;align-items:center;min-height:32px;color:inherit;text-decoration:none}.foot a:hover{color:var(--ink)}
.showcase{display:none}
@media (min-width:880px){
.stage.split{grid-template-columns:minmax(0,1fr) 440px;gap:clamp(36px,5vw,72px)}
.split .showcase{display:grid;justify-items:center;text-align:center}
.split .card .hero{display:none}
.split .card .content{padding:48px 44px 40px}.split h1{font-size:27px;margin-bottom:10px}.split .card p{margin-bottom:26px}
.showcase .disc{width:300px;height:300px;border-radius:50%;margin:0 0 48px;box-shadow:0 20px 64px -18px #2859bd80}
.disc .orbit{width:92%}
.showcase h2{text-wrap:balance;font-size:clamp(30px,3.5vw,38px);line-height:1.15;letter-spacing:-.025em;margin:0 0 14px;max-width:14em}
.showcase p{font-size:17px;max-width:26em}
}
@media (max-width:480px){.content{padding:24px 22px 26px}.hero{height:166px}.hero .orbit{width:148px}.hero img{width:132px;height:132px}h1{font-size:21px}}
@media (prefers-reduced-motion:no-preference){
.card{animation:arrive .52s cubic-bezier(.16,.8,.26,1)}
.orbit{animation:track 4.5s cubic-bezier(.28,.55,.35,1)}
.stage:has(.status:not(:empty)) .orbit{animation:none}
.stage:has(.actions button:disabled) .orbit{animation:track 2.8s linear infinite}
.card:has(.actions button:disabled)::before{animation:transmit 1.6s ease-in-out infinite}
button.provider::before{transition:opacity .18s}
.disc::before{transition:transform .42s cubic-bezier(.32,.72,0,1)}
.stage:has(.actions button:enabled:is(:hover,:focus-visible)) .disc::before{transform:rotate(12deg) scale(1.06)}
@keyframes transmit{from{transform:translateX(-80%)}to{transform:translateX(80%)}}
.disc img,.hero img{animation:lift 2.3s ease-in-out 2}
.go{transition:transform .22s ease}
button:hover:not(:disabled) .go,a.button:hover .go{transform:translateX(3px)}
@keyframes track{to{transform:rotate(420deg)}}
@keyframes lift{50%{transform:translateY(-5px)}}
@keyframes arrive{from{opacity:0;transform:translateY(12px)}}
}
@media (prefers-reduced-motion:reduce){button,a.button{transition:none}button:hover:not(:disabled),a.button:hover{transform:none}}
`

/** 72px copy of cognia-next/app/apple-icon.png for the header and browser tab. */
const PORTRAIT = "data:image/webp;base64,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"

/** The trailing arrow on a button that leaves the page. */
export const GO_ICON = `<svg class="go" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>`

export interface DocumentInput {
  locale: Locale
  title: string
  nonce: string
  body: string
  /** Serialised into `<script id="page-data" type="application/json">`. */
  data?: unknown
  script?: string
  /** The spot icon in the card's hero band; it says how things went. */
  icon: PageIcon
  /**
   * A wide-screen showcase beside the card (the sign-in page): the icon
   * large, a heading and a line. Narrow screens keep the card's hero instead.
   */
  showcase?: { heading: string; text: string }
}

export function renderDocument(input: DocumentInput): string {
  const lang = input.locale === "zh" ? "zh-CN" : "en"
  const data =
    input.data === undefined
      ? ""
      : `<script id="page-data" type="application/json">${jsonForScript(input.data)}</script>`
  const script = input.script ? `<script nonce="${input.nonce}">${input.script}</script>` : ""
  const art = (size: number) =>
    `<span class="orbit" aria-hidden="true"></span><img src="${PAGE_ICONS[input.icon]}" alt="" width="${size}" height="${size}" decoding="async">`
  const showcase = input.showcase
    ? `<section class="showcase"><div class="disc" data-icon="${input.icon}">${art(244)}</div><h2>${escapeHtml(input.showcase.heading)}</h2><p>${escapeHtml(input.showcase.text)}</p></section>`
    : ""
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><title>${escapeHtml(input.title)}</title>
<link rel="icon" type="image/webp" href="${PORTRAIT}">
<style nonce="${input.nonce}">${STYLE}</style></head>
<body><div class="page"><header class="top"><a class="brand" href="https://cognia.cn"><img class="portrait" alt="" width="32" height="32" src="${PORTRAIT}"><span>Cognia</span><small>${escapeHtml(t(input.locale, "brand.account"))}</small></a></header>
<div class="stage${showcase ? " split" : ""}">${showcase}<main class="card" data-icon="${input.icon}"><div class="hero">${art(148)}</div><div class="content">${input.body}</div></main></div>
<footer class="foot"><span>&copy; Cognia</span><span aria-hidden="true">&middot;</span><a href="https://cognia.cn">cognia.cn</a></footer></div>${data}${script}</body></html>`
}

export function htmlResponse(html: string, nonce: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "img-src 'self' data:",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join("; "),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
    },
  })
}
