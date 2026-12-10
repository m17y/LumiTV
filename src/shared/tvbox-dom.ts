import { DOMParser } from 'linkedom'

function select(html: string, selector: string) {
  if (html.length > 2 * 1024 * 1024 || selector.length > 2048) throw new Error('TVBox HTML 超出限制')
  const document = new DOMParser().parseFromString(html, 'text/html')
  let roots: (Document | Element)[] = [document as unknown as Document]
  for (const part of selector.split('&&').filter(Boolean)) {
    const indexes: number[] = []
    const css = part.replace(/:eq\((-?\d+)\)/g, (_, value: string) => { indexes.push(Number(value)); return '' })
    let nodes = roots.flatMap(root => Array.from(root.querySelectorAll(css || '*')))
    for (const index of indexes) nodes = [nodes[index < 0 ? nodes.length + index : index]!].filter(Boolean)
    roots = nodes
  }
  return roots.filter((node): node is Element => node.nodeType === 1).slice(0, 1000)
}

export function tvBoxDom(html: string, selector: string, operation: string, attribute = ''): string {
  const nodes = select(html, selector)
  if (operation === 'text') return nodes.map(node => node.textContent ?? '').join('')
  if (operation === 'attr') return nodes[0]?.getAttribute(attribute) ?? ''
  if (operation === 'html') return nodes[0]?.innerHTML ?? ''
  return JSON.stringify(nodes.map(node => ({ html: node.outerHTML, text: node.textContent ?? '',
    attribs: Object.fromEntries(Array.from(node.attributes).map(item => [item.name, item.value])) })))
}

export const CHEERIO_MODULE = `
function rows(html, selector) { return JSON.parse(__pandaDom(html, selector, 'nodes', '')); }
function wrap(nodes) {
  const result = { length: nodes.length,
    eq(i) { return wrap(nodes.slice(i < 0 ? nodes.length + i : i, (i < 0 ? nodes.length + i : i) + 1)); },
    first() { return this.eq(0); }, last() { return this.eq(-1); },
    find(selector) { return wrap(rows(nodes.map(n => n.html).join(''), selector)); },
    text() { return nodes.map(n => n.text).join(''); },
    attr(name) { return nodes[0] && nodes[0].attribs[name]; },
    html() { return nodes[0] ? __pandaDom(nodes[0].html, '*:eq(0)', 'html', '') : null; },
    toArray() { return nodes; }, get(i) { return i == null ? nodes : nodes[i < 0 ? nodes.length + i : i]; },
    each(fn) { nodes.forEach((node, i) => fn.call(node, i, node)); return this; },
    map(fn) { const values = nodes.map((node, i) => fn.call(node, i, node)); return { get: () => values, toArray: () => values }; }
  };
  nodes.forEach((node, i) => result[i] = node);
  return result;
}
function load(html) {
  const select = value => typeof value === 'string' ? wrap(rows(html, value)) : wrap(value ? [value] : []);
  select.root = () => wrap(rows(html, '*:eq(0)'));
  select.html = () => html;
  return select;
}
export default { load, jinja2: (text, values) => text.replace(/{{\\s*(\\w+)\\s*}}/g, (_, key) => values[key] == null ? '' : values[key]) };
`
