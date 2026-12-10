import cryptoSource from 'crypto-js/crypto-js.js?raw'

// The compatibility library executes inside QuickJS, alongside the downloaded spider.
export const TVBOX_CRYPTO_SOURCE = cryptoSource
export const TVBOX_CRYPTO_MODULE = 'export default globalThis.CryptoJS; export const CryptoJS = globalThis.CryptoJS;'
export const TVBOX_CATVOD_MODULE = `
export class Spider {
  init() {} homeContent() { return {}; } homeVideoContent() { return {}; }
  categoryContent() { return {list: []}; } detailContent() { return {list: []}; }
  searchContent() { return {list: []}; } playerContent(flag, id) { return {url: id, parse: 1}; }
  destroy() {} manualVideoCheck() { return false; } isVideoFormat() { return false; }
}
export const req = globalThis.req, request = globalThis.request, pdfa = globalThis.pdfa,
  pdfh = globalThis.pdfh, pd = globalThis.pd, local = globalThis.local,
  joinUrl = globalThis.joinUrl, urljoin = globalThis.urljoin;
export default Spider;
`
