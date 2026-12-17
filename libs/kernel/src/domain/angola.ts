/** Províncias de Angola (divisão político-administrativa de 2024). Partilhada pela plataforma e pelos portais. */
export const PROVINCES = [
  "Bengo",
  "Benguela",
  "Bié",
  "Cabinda",
  "Cuando",
  "Cuanza Norte",
  "Cuanza Sul",
  "Cubango",
  "Cunene",
  "Huambo",
  "Huíla",
  "Icolo e Bengo",
  "Luanda",
  "Lunda Norte",
  "Lunda Sul",
  "Malanje",
  "Moxico",
  "Moxico Leste",
  "Namibe",
  "Uíge",
  "Zaire",
] as const;

/** NIF angolano: 10 dígitos (empresas) ou até 14 caracteres alfanuméricos. Só confirma o formato. */
export function normalizeNif(raw: string): string | null {
  const nif = raw.replace(/[\s.-]/g, "").toUpperCase();
  return /^[0-9A-Z]{9,14}$/.test(nif) && /\d{6,}/.test(nif) ? nif : null;
}
