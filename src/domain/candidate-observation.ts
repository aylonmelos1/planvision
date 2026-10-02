import type { Evidence, SpatialTextRelation, VisionTile } from "./types";
import { formatVisualDescriptionProfile } from "./visual-description";

type CandidateObservation = Pick<
  Evidence,
  "shapeDescription" | "visualProfile" | "expandedShapeDescription" | "spatialTextRelations" | "retrySpatialTextRelations" | "colorSignal"
>;

const unconfirmedGeometry = (value: string | undefined): string | undefined => {
  const text = value?.trim();
  return text && !/^geometria não confirmada/i.test(text) ? text : undefined;
};

function formatRelation(relation: SpatialTextRelation): string {
  const position = {
    above: "acima",
    below: "abaixo",
    left: "à esquerda",
    right: "à direita"
  }[relation.position];
  const source = relation.source === "vector" ? "vetorial do PDF" : "OCR";
  return `${position}: ${relation.text} (${source})`;
}

/**
 * Build the neutral, image-free description used for a Jev decision and saved
 * alongside the resulting human review label. It deliberately contains no
 * class name or model conclusion.
 */
export function describeCandidateObservation(candidate: CandidateObservation | VisionTile): string | undefined {
  const parts: string[] = [];
  const shape = unconfirmedGeometry(candidate.shapeDescription);
  const expandedShape = unconfirmedGeometry(candidate.expandedShapeDescription);
  if (shape) parts.push(`Formato observado: ${shape}`);
  if (expandedShape && expandedShape !== shape) parts.push(`Geometria ampliada: ${expandedShape}`);
  if (candidate.visualProfile) parts.push(formatVisualDescriptionProfile(candidate.visualProfile));

  const relations = [...(candidate.spatialTextRelations || []), ...(candidate.retrySpatialTextRelations || [])];
  const seen = new Set<string>();
  const uniqueRelations = relations.filter((relation) => {
    const key = `${relation.position}:${relation.source}:${relation.text.trim().toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return Boolean(relation.text.trim());
  });
  if (uniqueRelations.length) parts.push(`Textos no recorte: ${uniqueRelations.map(formatRelation).join("; ")}`);

  const color = candidate.colorSignal === "red" ? "vermelho"
    : candidate.colorSignal === "green" ? "verde"
      : candidate.colorSignal === "red+green" ? "vermelho e verde" : undefined;
  if (color) parts.push(`Cor detectada localmente: ${color}`);

  const description = parts.join(". ").trim();
  return description ? description.slice(0, 1_200) : undefined;
}
