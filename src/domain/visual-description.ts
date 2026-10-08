import type { VisualDescriptionProfile } from "./types";

const PROFILE_SCHEMA = "planvision.visual-description.v1" as const;
const COLOR_WORDS = /\b(vermelh[oa]s?|laranj[ae]s?|amarel[oa]s?|verde[s]?|azul(?:-claro|-escuro)?|branc[oa]s?|pret[oa]s?|cinza[s]?)\b/giu;
const APPEARANCE_WORDS = /\b(?:preenchid[oa]s?|vazad[oa]s?|hachur\w*|tracejad\w*|pontilhad\w*|contorno|preenchimento|preto|preta|branco|branca)\b/giu;
const COMPOSITION_PHRASES = /\b(?:contém|contendo|com)\s+([^.;]+)/giu;
const SHAPE_PHRASE = /\b(?:triângulo|triangular|quadrado|quadrada|quadrangular|retângulo|retangular|círculo|circular|trapézio|trapezoidal|losango|octógono|octogonal|polígono|poligonal|oval|arco|seta|faixa|grelha|linha|caixa|painel|reservatório|tanque|haste)\b(?:\s+(?:vazado|vazada|aberto|aberta|fechado|fechada|horizontal|vertical|preenchido|preenchida|central|externo|externa|interno|interna|baixo|baixa|largo|larga|estreito|estreita|irregular|facetado|facetada))?/iu;

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

/**
 * Conservative migration path for the curated IT4 prose already in the seed.
 * It extracts only explicit geometry/appearance words and keeps the complete
 * original description as a detail so the conversion cannot discard evidence.
 */
export function visualProfileFromCuratedText(description: string | undefined): VisualDescriptionProfile | undefined {
  const text = description?.trim();
  if (!text) return undefined;

  const shape = text.match(SHAPE_PHRASE)?.[0] || "";
  const appearanceTerms = [...text.matchAll(APPEARANCE_WORDS)].map((match) => match[0].toLocaleLowerCase("pt-BR"));
  APPEARANCE_WORDS.lastIndex = 0;
  const colorMatches = [...text.matchAll(COLOR_WORDS)].map((match) => match[0].toLocaleLowerCase("pt-BR"));
  COLOR_WORDS.lastIndex = 0;
  const composition = unique([...text.matchAll(COMPOSITION_PHRASES)].map((match) => (match[1] || "").trim()));
  COMPOSITION_PHRASES.lastIndex = 0;
  const firstClause = text.split(/[.;]+/).map((part) => part.trim()).filter(Boolean)[0] || text;

  return {
    schemaVersion: PROFILE_SCHEMA,
    source: "curated_text",
    globalForm: {
      silhouette: shape || firstClause,
      composition
    },
    appearance: {
      colors: unique(colorMatches),
      fillAndTexture: unique(appearanceTerms),
      lineStyle: ""
    },
    // Keep the original curator prose intact. This protects details that a
    // conservative shape/appearance extractor cannot reliably split.
    specificFeatures: [text],
    notObserved: []
  };
}

export function formatVisualDescriptionProfile(profile: VisualDescriptionProfile): string {
  const sections: string[] = [];
  const global = [profile.globalForm.silhouette, ...profile.globalForm.composition].filter(Boolean);
  if (global.length) sections.push(`Grandes formas: ${unique(global).join("; ")}`);

  const appearance = [
    ...profile.appearance.colors.map((color) => `cor ${color}`),
    ...profile.appearance.fillAndTexture,
    profile.appearance.lineStyle
  ].filter(Boolean);
  if (appearance.length) sections.push(`Cores e texturas: ${unique(appearance).join("; ")}`);

  if (profile.specificFeatures.length) sections.push(`Formas específicas: ${unique(profile.specificFeatures).join("; ")}`);
  if (profile.notObserved.length) sections.push(`Não observado: ${unique(profile.notObserved).join("; ")}`);
  return sections.join(". ").slice(0, 4_000);
}

export function parseVisualProfile(value: unknown): VisualDescriptionProfile | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const globalInput = input.globalForm && typeof input.globalForm === "object" && !Array.isArray(input.globalForm)
    ? input.globalForm as Record<string, unknown> : {};
  const appearanceInput = input.appearance && typeof input.appearance === "object" && !Array.isArray(input.appearance)
    ? input.appearance as Record<string, unknown> : {};
  const confidenceInput = input.observationConfidence && typeof input.observationConfidence === "object" && !Array.isArray(input.observationConfidence)
    ? input.observationConfidence as Record<string, unknown> : undefined;
  const strings = (candidate: unknown, limit = 12): string[] => Array.isArray(candidate)
    ? unique(candidate.filter((part): part is string => typeof part === "string").map((part) => part.slice(0, 300))).slice(0, limit)
    : [];
  const confidence = (candidate: unknown): number | undefined => typeof candidate === "number" && Number.isFinite(candidate)
    ? Math.max(0, Math.min(1, candidate)) : undefined;

  const result: VisualDescriptionProfile = {
    schemaVersion: PROFILE_SCHEMA,
    source: input.source === "muse_generated" || input.source === "gemini_generated" || input.source === "human_reviewed" || input.source === "curated_text"
      ? input.source : undefined,
    globalForm: {
      silhouette: typeof globalInput.silhouette === "string" ? globalInput.silhouette.trim().slice(0, 300) : "",
      composition: strings(globalInput.composition)
    },
    appearance: {
      colors: strings(appearanceInput.colors),
      fillAndTexture: strings(appearanceInput.fillAndTexture),
      lineStyle: typeof appearanceInput.lineStyle === "string" ? appearanceInput.lineStyle.trim().slice(0, 300) : ""
    },
    specificFeatures: strings(input.specificFeatures),
    notObserved: strings(input.notObserved),
    observationConfidence: confidenceInput ? {
      globalForm: confidence(confidenceInput.globalForm),
      appearance: confidence(confidenceInput.appearance),
      specificFeatures: confidence(confidenceInput.specificFeatures)
    } : undefined
  };
  const hasContent = result.globalForm.silhouette || result.globalForm.composition.length
    || result.appearance.colors.length || result.appearance.fillAndTexture.length || result.appearance.lineStyle
    || result.specificFeatures.length || result.notObserved.length;
  return hasContent ? result : undefined;
}
