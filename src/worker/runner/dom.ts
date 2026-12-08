// A narrow DOMParser shim for the worker (there is no DOM in a dedicated
// worker, and @developmentseed/geotiff reaches for DOMParser when a COG
// carries a GDALMetadata tag: dist/gdal-metadata.js does
// `new DOMParser().parseFromString(xml, "text/xml")`, checks
// `documentElement.tagName === "GDALMetadata"`, then walks
// `root.querySelectorAll("Item")` reading getAttribute("name"|"sample") and
// textContent).
//
// That is the only DOMParser use in the decode path, so this shim implements
// exactly that contract and fails loudly on anything else — cheaper and more
// honest than pulling a DOM implementation into the bundle.

interface ShimElement {
  tagName: string;
  getAttribute(name: string): string | null;
  textContent: string;
  querySelectorAll(selector: string): ShimElement[];
}

interface ShimDocument {
  documentElement: ShimElement;
}

const ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    }
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return ENTITIES[entity] ?? whole;
  });
}

function parseAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([\w:.-]+)\s*=\s*"([^"]*)"|([\w:.-]+)\s*=\s*'([^']*)'/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1] ?? match[3] ?? "";
    const value = match[2] ?? match[4] ?? "";
    attributes.set(name, decodeEntities(value));
  }
  return attributes;
}

function element(tagName: string, attrSource: string, text: string): ShimElement {
  const attributes = parseAttributes(attrSource);
  return {
    tagName,
    textContent: decodeEntities(text),
    getAttribute: (name) => attributes.get(name) ?? null,
    querySelectorAll: () => [],
  };
}

export function parseXml(xml: string): ShimDocument {
  const rootMatch = /<([\w:.-]+)((?:\s+[^>]*?)?)>/.exec(xml);
  if (rootMatch === null) throw new Error("DOMParser shim: no root element");
  const rootTag = rootMatch[1]!;
  // Scan inside the root element only — matching over the whole document
  // would let the root's own match swallow its children.
  const inner = xml.slice(rootMatch.index + rootMatch[0].length, xml.lastIndexOf("</"));
  const children: ShimElement[] = [];
  const itemPattern = /<([\w:.-]+)((?:\s+[^>]*?)?)>([\s\S]*?)<\/\1>/g;
  for (const match of inner.matchAll(itemPattern)) {
    children.push(element(match[1]!, match[2] ?? "", match[3] ?? ""));
  }
  const root: ShimElement = {
    tagName: rootTag,
    textContent: "",
    getAttribute: () => null,
    querySelectorAll: (selector) => {
      if (!/^[\w:.-]+$/.test(selector)) {
        throw new Error(
          `DOMParser shim: only simple tag selectors are supported, got "${selector}"`,
        );
      }
      return children.filter((child) => child.tagName === selector);
    },
  };
  return { documentElement: root };
}

/** Installs the shim only if the environment has no DOMParser (worker), so
 *  happy-dom/node tests keep the real thing. */
export function installDoMParserShim(): void {
  const scope = globalThis as { DOMParser?: unknown };
  if (scope.DOMParser !== undefined) return;
  scope.DOMParser = class {
    parseFromString(xml: string, _type?: string): ShimDocument {
      return parseXml(xml);
    }
  };
}
