# Matriz de requisitos (preliminar)

Versão de 2026-12-17. **Não implementar a partir desta matriz sem confirmar cada linha na documentação Schema 2.**

**Confiança**

- **Oficial:** texto de uma página da AGT, lido através do índice de um motor de pesquisa (não da página completa).
- **Secundária:** consultoras, imprensa ou resumos da lei.
- **Pedido:** indicado pelo proprietário do projecto; ainda sem fonte lida.

**Estado no código:** `Falta`, `Parcial`, `Conforme`.

## Serviços

| ID | Requisito | Confiança | Estado |
|---|---|---|---|
| S-01 | Homologação: `https://sifphml.minfin.gov.ao/sigt/fe/v1/…`; produção: `https://sifp.minfin.gov.ao/sigt/fe/v1/…` (confirmado para `registarFactura` e `validarDocumento`) | Oficial [1][2] | Falta |
| S-02 | Sete serviços: `registarFactura`, `obterEstado`, `listarFacturas`, `consultarFactura`, `solicitarSerie`, `listarSeries`, `validarDocumento` | Oficial [3] | Falta |
| S-03 | `schemaVersion` `"2.0"` nas páginas da versão 2 | Oficial [1][2] | Falta |
| S-04 | Até 30 documentos por pedido de `registarFactura` | Oficial [1] | Falta |
| S-05 | Validação assíncrona: `registarFactura` devolve um `requestID` e o resultado consulta-se em `obterEstado` | Secundária [9] | Falta |
| S-06 | `obterEstado`: E96 (em processamento), E97 (pedido cedo demais), E95 (NIF do emitente não coincide); chamada: E98 (demasiados pedidos repetidos) | Oficial [4] | Falta |
| S-07 | Basic Auth | Pedido | Falta |
| S-08 | `validarDocumento`: `action` `C` (confirmar) ou `R` (rejeitar), pelo **adquirente** | Oficial [2] | Falta |

## Documento

| ID | Requisito | Confiança | Estado |
|---|---|---|---|
| D-01 | `documentNo`: 8 a 60 caracteres, gerado pelo software, formato SAF-T (AO) | Oficial [1] | Falta |
| D-02 | `documentType` de dois caracteres: FT, FR, NC, ND, RG e outros | Oficial [1] | Falta |
| D-03 | `documentStatus`: `N` (normal); `C` (corrige um documento rejeitado, com `rejectedDocumentNo` obrigatório) | Oficial [1] | Falta |
| D-04 | `documentDate` e `systemEntryDate` obrigatórios | Oficial [1] | Falta |
| D-05 | Linhas com `lineNumber`, `productCode`, `quantity`, `unitPrice` e `taxes` (`taxType`, `taxCode`, `taxPercentage`, `taxContribution`) | Oficial [1], só no exemplo | Falta |
| D-06 | `documentTotals`: `taxPayable`, `netTotal`, `grossTotal` | Oficial [1], só no exemplo | Falta |
| D-07 | NIF `999999999` quando o comprador nacional não é identificado | Oficial [1] | Falta |
| D-08 | Arredondamento até 10 casas decimais | Pedido | Falta |
| D-09 | Motivo da não liquidação do imposto no documento (DP 71/25, art. 10.º) | Secundária [6] | Falta |
| D-10 | Valores em kwanzas, com o total por extenso, em português (art. 10.º) | Secundária [6] | Parcial: só há kwanzas |
| D-11 | Emissão até ao 5.º dia útil após a operação (art. 8.º) | Secundária [6] | Falta |
| D-12 | Anulação ou rectificação por nota de crédito, com excepções (art. 8.º) | Secundária [6] | Falta |
| D-13 | Prestações de ensino por estabelecimentos enquadrados na lei de bases da educação constam da lista de isenções de IVA (Lei 14/23) | Secundária [8] | Falta o código |

## Séries

| ID | Requisito | Confiança | Estado |
|---|---|---|---|
| R-01 | A AGT gera as séries; pedem-se em `solicitarSerie` | Oficial [5] | Falta |
| R-02 | Pedido com `seriesYear`, `documentType`, `establishmentNumber` e `seriesContingencyIndicator` (`N` ou `C`) | Oficial [5] | Falta |
| R-03 | Até 15 de Dezembro só se pedem séries do ano em curso; depois, também do seguinte | Oficial [5] | Falta |
| R-04 | O estabelecimento tem de estar registado no Portal do Contribuinte (E48) | Oficial [5] | Falta |
| R-05 | A resposta traz o código, a quantidade autorizada e o primeiro e último números | Oficial [5] | Falta |
| R-06 | O contribuinte tem de ter aderido à facturação electrónica (E06) e ter actividade registada (E30) | Oficial [5] | Falta |

## Assinaturas e chaves

| ID | Requisito | Confiança | Estado |
|---|---|---|---|
| K-01 | JWS com RS256; RSA de pelo menos 2048 bits, 4096 recomendados; PEM | Oficial [7] | Falta |
| K-02 | O produtor gera o seu par; envia só a chave pública no Portal do Parceiro e pode ter mais do que uma activa, para rotação | Oficial [7] | Falta |
| K-03 | As chaves do contribuinte são emitidas pela AGT, na conta do contribuinte no portal | Oficial [7] | Falta |
| K-04 | `jwsSoftwareSignature`: chave do produtor, sobre todos os campos de `softwareInfo` | Oficial [5] | Falta |
| K-05 | `jwsDocumentSignature`: chave do emitente, sobre `documentNo`, `taxRegistrationNumber`, `documentType`, `documentDate`, `customerTaxID`, `customerCountry`, `companyName` e `documentTotals` | Oficial [1] | Falta |
| K-06 | `jwsSignature`: chave do emitente; os campos mudam com o serviço | Oficial [2][5] | Falta |
| K-07 | Erros de assinatura: E08 e E39 (software), E40 (documento ou chamada) | Oficial [1][5] | Falta |

## Software e operação

| ID | Requisito | Confiança | Estado |
|---|---|---|---|
| O-01 | Software validado pela AGT antes do uso | Secundária [6][10] | Falta |
| O-02 | QR code nos documentos impressos: modelo 2, versão 4, correcção M, PNG de 350×350, logótipo com menos de 20% | Secundária [6] | Falta |
| O-03 | Contingência: emitir sem ligação com a menção "emitido em contingência, pendente de autorização" e enviar depois (art. 18.º) | Secundária [6] | Falta |
| O-04 | Integridade, cópias de segurança e conservação durante o prazo legal (arts. 22.º, 26.º e 27.º) | Secundária [6] | Parcial |
| O-05 | Isolamento fiscal por contribuinte | Pedido | Conforme nos dados, emitente e credenciais (testado); séries e documentos no módulo 3 |

## Calendário

| Data | O que se aplica | Confiança |
|---|---|---|
| 2026-01-01 | Grandes contribuintes e fornecedores do Estado | Secundária [6][10] |
| **2027-01-01** | **Todos os contribuintes dos regimes Geral e Simplificado do IVA**, segundo um comunicado da AGT de 2026-10-02 | Secundária [6], a confirmar com urgência |

A adesão é voluntária no Regime de Exclusão.

## Contradições encontradas

1. As páginas fixam as assinaturas em 256 caracteres, mas também dizem que o tamanho depende da chave. Uma assinatura RSA de 2048 bits tem 256 **bytes**, ou seja, 342 caracteres em Base64URL.
2. Uma página diz que se assina o objecto inteiro; outra lista campos concretos (K-05).
3. Um URL de `solicitarSerie` aparece com `/ws/` num ambiente e sem ele no outro.
4. Os dois portais mostram versões diferentes em `schemaVersion` ("2.0" e "1.2").
5. As páginas indexadas não mencionam Basic Auth.

## Fontes

1. [AGT · Registar Factura](https://quiosqueagt.minfin.gov.ao/doc-agt/faturacao-electronica/1/servicos/registar.html) e [versão do Portal do Parceiro](https://portaldoparceiro.minfin.gov.ao/doc-agt/faturacao-electronica/1/servicos/registar.html)
2. [AGT · Validar Documento (v2)](https://portaldoparceiro.minfin.gov.ao/doc-agt/doc-agt/2/servicos/servicos_validar_fatura.html)
3. [AGT · Serviços Especificados (v2)](https://quiosqueagt.minfin.gov.ao/doc-agt/doc-agt/2/servicos/especificados.html)
4. [AGT · Consultar Estado](https://quiosqueagt.minfin.gov.ao/doc-agt/faturacao-electronica/1/servicos/consultar.html)
5. [AGT · Solicitar Série](https://quiosqueagt.minfin.gov.ao/doc-agt/faturacao-electronica/1/servicos/solicitar.html)
6. [LookupTax · Angola](https://www.lookuptax.com/docs/einvoicing/agt-facturacao-electronica-einvoicing-angola) e [lex.ao · DP 71/25](https://lex.ao/docs/presidente-da-republica/2025/decreto-presidencial-n-o-71-25-de-20-de-marco/)
7. [AGT · Gestão de Certificados e Chaves](https://quiosqueagt.minfin.gov.ao/doc-agt/faturacao-electronica/1/gestao.html) e [Estrutura das Assinaturas](https://quiosqueagt.minfin.gov.ao/doc-agt/faturacao-electronica/1/estrutura.html)
8. [lex.ao · Lei 14/23](https://lex.ao/docs/assembleia-nacional/2023/lei-n-o-14-23-de-28-de-dezembro/)
9. [GitHub · e-invoice-confirmation](https://github.com/ovandunen/e-invoice-confirmation) (projecto comunitário, não oficial)
10. [PwC Angola](https://www.pwc.com/ao/pt/servicos/advisory/consulting/facturacao-electronica.html) e [EY Angola](https://www.ey.com/pt_ao/technical/tax-alerts/facturacao-electronica-a-partir-de-1-de-janeiro-de-2026)
