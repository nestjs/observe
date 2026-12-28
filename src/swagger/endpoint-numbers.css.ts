/**
 * How the numbers look: in the page's own type and colours, which it has a
 * light and a dark set of, so they are taken from around the numbers rather
 * than named. Red alone is their own, for what is slow or failing.
 *
 * `customCss` goes into the page as it is, for every visitor: the comments
 * stay here. Swagger UI 4 has the row's arrow inside the row's button, and 5
 * beside it, hence its `order`. Up to 5.9 a row's path and description have
 * nothing around them, hence the grid on a phone, which stacks them as later
 * versions do. What a row does for its numbers it does in rows that have some:
 * a page is not laid out anew for a few of them.
 */
export const ENDPOINT_NUMBERS_CSS = `
.swagger-ui .opblock-summary-path-description-wrapper:has(.observe-numbers) { flex-wrap: nowrap; }
.swagger-ui .observe-numbers ~ .opblock-summary-description { flex: 1; min-width: 0; }
.swagger-ui .observe-numbers { display: flex; flex-shrink: 0; gap: 18px; order: 3; margin-left: auto; color: inherit; font: 600 12px/20px monospace; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.swagger-ui .observe-numbers > span:nth-child(1) { min-width: 84px; }
.swagger-ui .observe-numbers > span:nth-child(2) { min-width: 94px; }
.swagger-ui .observe-numbers > span:nth-child(3) { min-width: 56px; }
.swagger-ui .observe-numbers i { font-style: normal; font-weight: 400; opacity: 0.8; }
.swagger-ui .opblock-summary-control:has(.observe-numbers) > svg { order: 4; margin-left: 10px; }
.swagger-ui .observe-bad { color: #c4243d; }
.swagger-ui .observe-panel .opblock-section-header a { color: inherit; font: 600 12px sans-serif; }
.swagger-ui .observe-body { display: flex; align-items: flex-end; gap: 40px; min-height: 86px; padding: 18px 20px 20px; }
.swagger-ui .observe-body dl { display: flex; gap: 32px; margin: 0; }
.swagger-ui .observe-body dt { font: 400 12px/18px sans-serif; opacity: 0.8; }
.swagger-ui .observe-body dd { margin: 0; font: 600 18px/26px monospace; white-space: nowrap; }
.swagger-ui .observe-body svg { flex: 1; min-width: 0; height: 48px; }
.swagger-ui .observe-body rect { fill: currentColor; fill-opacity: 0.4; }
.swagger-ui .observe-body rect.observe-hour { fill-opacity: 0; }
.swagger-ui .observe-body g:hover rect.observe-hour { fill-opacity: 0.1; }
.swagger-ui .observe-body rect.observe-failed { fill: #c4243d; fill-opacity: 1; }
.swagger-ui .observe-others { padding: 0 20px 20px; }
.swagger-ui .observe-others h5 { margin: 0; padding: 12px 0 8px; border-top: 1px solid rgba(128, 128, 128, 0.4); color: inherit; font: 700 12px sans-serif; }
.swagger-ui .observe-others p { display: flex; gap: 20px; margin: 0; padding: 5px 0; color: inherit; font: 400 14px/20px sans-serif; }
.swagger-ui .observe-others b { flex: 0 0 64px; font-weight: 400; }
html.dark-mode .swagger-ui .observe-bad { color: #ff8f9c; }
html.dark-mode .swagger-ui .observe-body rect.observe-failed { fill: #ff8f9c; }
@media (max-width: 760px) {
.swagger-ui .opblock-summary-path-description-wrapper:has(.observe-numbers) { flex-wrap: wrap; min-width: 0; }
.swagger-ui .opblock-summary-control:has(.observe-numbers) { min-width: 0; }
.swagger-ui .opblock-summary-control:has(> .observe-numbers) { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; row-gap: 2px; }
.swagger-ui .opblock-summary-control:has(> .observe-numbers) > * { grid-column: 2; }
.swagger-ui .opblock-summary-control:has(> .observe-numbers) > .opblock-summary-method { grid-area: 1 / 1 / span 3; }
.swagger-ui .opblock-summary-control:has(> .observe-numbers) > svg { grid-area: 1 / 3 / span 3; }
.swagger-ui .opblock-summary-control:has(> .observe-numbers) > .opblock-summary-description, .swagger-ui .opblock-summary-control > .observe-numbers { padding: 0 10px; }
.swagger-ui .observe-numbers { flex: 1 0 100%; flex-wrap: wrap; gap: 0 14px; margin-left: 0; text-align: left; }
.swagger-ui .observe-numbers > span:nth-child(n) { min-width: 0; }
.swagger-ui .observe-body { flex-direction: column; align-items: stretch; gap: 16px; }
.swagger-ui .observe-body dl { flex-wrap: wrap; gap: 12px 28px; }
.swagger-ui .observe-body svg { flex: none; width: 100%; }
}`;
