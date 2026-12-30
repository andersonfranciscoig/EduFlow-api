/** Os tipos aceites nos comprovativos de pagamento (subscrição e créditos de email). */
export type ProofMime = "application/pdf" | "image/jpeg" | "image/png" | "image/webp";

const EXTENSION: Record<ProofMime, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** O tipo REAL do ficheiro, pelos primeiros bytes (nunca pelo nome nem pelo tipo que o browser indicou). */
export function sniffProof(b: Buffer): ProofMime | null {
  if (b.length >= 5 && b.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/**
 * Um comprovativo carregado: só PDF ou imagem verdadeiros. Guarda-se com o tipo real e um nome seguro
 * (sem caminhos nem caracteres estranhos), para que um ficheiro disfarçado (ex.: HTML com nome .pdf)
 * nunca chegue à equipa.
 */
export function checkProof(file: { fileName: string; content: Buffer }): { ok: true; file: { fileName: string; mimeType: ProofMime; content: Buffer } } | { ok: false } {
  const mimeType = sniffProof(file.content);
  if (!mimeType) return { ok: false };
  const base =
    file.fileName
      .replace(/^.*[\\/]/, "")
      .replace(/\.[^.]+$/, "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9 _-]+/g, "")
      .trim()
      .slice(0, 80) || "comprovativo";
  return { ok: true, file: { fileName: `${base}.${EXTENSION[mimeType]}`, mimeType, content: file.content } };
}
