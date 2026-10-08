import * as z from "zod/v4";

const shortText = (max: number) => z.string().trim().min(1).max(max);

const visualProfileSchema = z.object({
  schemaVersion: z.literal("planvision.visual-description.v1"),
  source: z.enum(["muse_generated", "gemini_generated", "curated_text"]).optional(),
  globalForm: z.object({
    silhouette: z.string().max(300).default(""),
    composition: z.array(shortText(300)).max(12).default([])
  }).strict(),
  appearance: z.object({
    colors: z.array(shortText(120)).max(12).default([]),
    fillAndTexture: z.array(shortText(300)).max(12).default([]),
    lineStyle: z.string().max(300).default("")
  }).strict(),
  specificFeatures: z.array(shortText(300)).max(12).default([]),
  notObserved: z.array(shortText(300)).max(12).default([]),
  observationConfidence: z.object({
    globalForm: z.number().min(0).max(1).optional(),
    appearance: z.number().min(0).max(1).optional(),
    specificFeatures: z.number().min(0).max(1).optional()
  }).strict().optional()
}).strict();

const spatialTextRelationSchema = z.object({
  text: shortText(120),
  position: z.enum(["above", "below", "left", "right"]),
  source: z.enum(["vector", "ocr"])
}).strict();

export const candidateComparisonInputSchema = z.object({
  pageNumber: z.number().int().min(1).max(1000).default(1),
  candidateKind: z.enum(["point", "line_area", "unknown"]).optional(),
  candidateFamily: z.enum(["E", "HID", "S"]).optional(),
  anchorText: z.string().trim().max(120).optional(),
  nearbyCodeTexts: z.array(shortText(120)).max(12).optional(),
  shapeDescription: z.string().trim().max(2000).optional(),
  visualProfile: visualProfileSchema.optional(),
  spatialTextRelations: z.array(spatialTextRelationSchema).max(20).optional(),
  expandedShapeDescription: z.string().trim().max(2000).optional(),
  retrySpatialTextRelations: z.array(spatialTextRelationSchema).max(20).optional(),
  colorSignal: z.enum(["red", "green", "red+green"]).optional()
}).strict().refine((input) => {
  const profile = input.visualProfile;
  const hasVisualObservation = Boolean(profile && (
    profile.globalForm.silhouette.trim()
    || profile.globalForm.composition.length
    || profile.appearance.colors.length
    || profile.appearance.fillAndTexture.length
    || profile.appearance.lineStyle.trim()
    || profile.specificFeatures.length
  ));
  return Boolean(input.anchorText?.trim()
    || input.nearbyCodeTexts?.length
    || input.shapeDescription?.trim()
    || hasVisualObservation
    || input.spatialTextRelations?.length
    || input.expandedShapeDescription?.trim()
    || input.retrySpatialTextRelations?.length);
}, "Informe ao menos um código, descrição ou relação observada do candidato");

export const libraryListInputSchema = z.object({
  query: z.string().trim().max(120).optional(),
  category: z.string().trim().max(120).optional(),
  measurementType: z.enum(["point", "line_area"]).optional(),
  limit: z.number().int().min(1).max(100).default(50)
}).strict();

const MAX_MUSE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_MUSE_BASE64_CHARS = Math.ceil(MAX_MUSE_IMAGE_BYTES / 3) * 4;

function isCanonicalBase64(value: string): boolean {
  if (value.length < 16 || value.length > MAX_MUSE_BASE64_CHARS || value.length % 4 !== 0) return false;
  let paddingStarted = false;
  let paddingCount = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const alphabet = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
      || (code >= 48 && code <= 57) || code === 43 || code === 47;
    if (alphabet && !paddingStarted) continue;
    if (code === 61 && index >= value.length - 2) {
      paddingStarted = true;
      paddingCount += 1;
      continue;
    }
    return false;
  }
  if (paddingCount > 2) return false;
  return Buffer.from(value, "base64").toString("base64") === value;
}

export const museImageInputSchema = z.object({
  imageBase64: z.string().refine((value) => isCanonicalBase64(value),
  "A imagem precisa ser base64 canônico de até 4 MiB"),
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp"])
}).strict().refine(({ imageBase64 }) => {
  const decoded = Buffer.from(imageBase64, "base64");
  return decoded.length > 0 && decoded.length <= MAX_MUSE_IMAGE_BYTES;
}, "A imagem precisa ser base64 canônico de até 4 MiB").refine(({ imageBase64, mediaType }) => {
  const bytes = Buffer.from(imageBase64, "base64");
  if (mediaType === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mediaType === "image/jpeg") return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
}, "O mediaType precisa corresponder à assinatura PNG, JPEG ou WebP da imagem");

export type CandidateComparisonInput = z.infer<typeof candidateComparisonInputSchema>;
export type LibraryListInput = z.infer<typeof libraryListInputSchema>;
export type MuseImageInput = z.infer<typeof museImageInputSchema>;
