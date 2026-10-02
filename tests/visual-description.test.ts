import { describe, expect, it } from "vitest";
import { formatVisualDescriptionProfile, parseVisualProfile, visualProfileFromCuratedText } from "../src/domain/visual-description";

describe("descrições visuais em camadas", () => {
  it("separa formas e aparência explícitas sem perder a descrição curada", () => {
    const original = "No símbolo IT4 do extintor portátil, um triângulo vazado contém um círculo central preenchido. Não há base de suporte sob o triângulo.";
    const profile = visualProfileFromCuratedText(original);

    expect(profile).toMatchObject({
      source: "curated_text",
      globalForm: {
        silhouette: "triângulo vazado",
        composition: ["um círculo central preenchido"]
      },
      appearance: { fillAndTexture: ["vazado", "preenchido"] },
      specificFeatures: [original]
    });
    expect(formatVisualDescriptionProfile(profile!)).toContain("Grandes formas: triângulo vazado; um círculo central preenchido");
    expect(formatVisualDescriptionProfile(profile!)).toContain("Formas específicas: " + original);
  });

  it("trata campos ausentes como não observados e limita a confiança", () => {
    const profile = parseVisualProfile({
      schemaVersion: "versão futura",
      globalForm: { silhouette: "círculo", composition: [] },
      appearance: { colors: [], fillAndTexture: [], lineStyle: "" },
      specificFeatures: [],
      notObserved: ["cor"],
      observationConfidence: { globalForm: 1.4, appearance: -0.2 }
    });

    expect(profile).toMatchObject({
      schemaVersion: "planvision.visual-description.v1",
      globalForm: { silhouette: "círculo" },
      notObserved: ["cor"],
      observationConfidence: { globalForm: 1, appearance: 0 }
    });
    expect(parseVisualProfile({ globalForm: {}, appearance: {} })).toBeUndefined();
  });
});
