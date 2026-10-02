import { readFile } from "node:fs/promises";
import { Catalog, CatalogItem } from "../domain/types";
import { parseVisualProfile, visualProfileFromCuratedText } from "../domain/visual-description";

export const normalizeText = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export async function loadCatalog(filename: string): Promise<Catalog> {
  const parsed = JSON.parse(await readFile(filename, "utf8")) as { version: string; source: string; items: CatalogItem[] };
  if (!parsed.version || !Array.isArray(parsed.items) || parsed.items.length === 0) {
    throw new Error("Catalog is empty or invalid");
  }
  return {
    ...parsed,
    items: parsed.items.map((item) => ({
      ...item,
      visualProfile: parseVisualProfile(item.visualProfile) || visualProfileFromCuratedText(item.visualDescription)
    }))
  };
}

export function catalogItemSearchText(item: CatalogItem): string[] {
  return [item.name, ...item.aliases].map(normalizeText).filter(Boolean);
}

export function findCatalogMatches(text: string, catalog: Catalog): CatalogItem[] {
  const normalized = normalizeText(text);
  if (!normalized) return [];
  return catalog.items
    .map((item) => {
      const terms = catalogItemSearchText(item);
      const best = terms.reduce((score, term) => {
        if (normalized.includes(term)) return Math.max(score, term.length);
        const words = term.split(" ").filter((word) => word.length > 2);
        const matched = words.filter((word) => normalized.includes(word)).length;
        return Math.max(score, matched / Math.max(words.length, 1));
      }, 0);
      return { item, score: best };
    })
    .filter(({ score }) => score >= 4 || score >= 0.75)
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item);
}

export function catalogItemById(catalog: Catalog, id: string): CatalogItem {
  const item = catalog.items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`Unknown catalog item: ${id}`);
  return item;
}
