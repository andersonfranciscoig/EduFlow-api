/**
 * EMISSÃO FISCAL BLOQUEADA. Enquanto o EduFlow não estiver certificado pela AGT, nenhum documento fiscal
 * (factura, factura-recibo, recibo, notas de crédito/débito, séries, assinaturas, QR codes, comunicação à AGT)
 * se emite pela plataforma.
 *
 * É uma constante de propósito: não há variável de ambiente, definição nem permissão que a mude.
 * Só uma nova versão do código, revista, a pode alterar.
 */
export const FISCAL_EMISSION = {
  available: false,
  code: "FISCAL_EMISSION_UNAVAILABLE",
  title: "Facturação electrónica temporariamente indisponível",
  message: [
    "Estamos a concluir os procedimentos de registo, certificação e validação técnica do EduFlow junto da Administração Geral Tributária (AGT).",
    "Por esse motivo, a emissão de documentos fiscais através da plataforma encontra-se temporariamente indisponível.",
    "A nossa equipa está a trabalhar para disponibilizar esta funcionalidade assim que todos os requisitos legais e técnicos estiverem devidamente cumpridos.",
    "Enquanto isso, poderá continuar a utilizar normalmente as restantes funcionalidades de gestão financeira, incluindo cobranças, registo de pagamentos, consulta de dívidas e comprovativos internos.",
    "Agradecemos a sua compreensão.",
  ],
} as const;

/** O que se escreve em todos os comprovativos internos. */
export const INTERNAL_RECEIPT_LABEL = "COMPROVATIVO INTERNO DE PAGAMENTO — NÃO É FACTURA FISCAL";
