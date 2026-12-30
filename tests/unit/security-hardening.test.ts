import assert from "node:assert/strict";
import { test } from "node:test";
import type { NextFunction, Request, Response } from "express";
import { checkProof, sniffProof } from "../../apps/platform-api/src/modules/platform/schools/domain/proof-file";
import { securityHeaders } from "../../libs/kernel/src/presentation/security-headers";

const PDF = Buffer.from("%PDF-1.4\n%teste\n%%EOF\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);

test("comprovativos: só PDF ou imagem verdadeiros, guardados com o tipo real e um nome seguro", () => {
  assert.equal(sniffProof(PDF), "application/pdf");
  assert.equal(sniffProof(PNG), "image/png");
  assert.equal(sniffProof(JPG), "image/jpeg");
  assert.equal(sniffProof(WEBP), "image/webp");

  // disfarces: HTML/SVG/script com nome e tipo de PDF são recusados
  for (const fake of ["<html><script>alert(1)</script></html>", "<svg onload=alert(1)>", "MZ\x90\x00executavel", ""]) {
    assert.equal(checkProof({ fileName: "comprovativo.pdf", content: Buffer.from(fake) }).ok, false, fake);
  }

  // o tipo e a extensão vêm do conteúdo; o nome perde caminhos e caracteres perigosos
  const r = checkProof({ fileName: "../../etc/<script>talão \"x\".pdf", content: PNG });
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.file.mimeType, "image/png");
    assert.equal(r.file.fileName, "scripttalao x.png");
  }
  const blank = checkProof({ fileName: "???.pdf", content: PDF });
  assert.ok(blank.ok && blank.file.fileName === "comprovativo.pdf");
});

test("APIs: cabeçalhos de segurança em todas as respostas (HSTS só em produção; a documentação sem CSP)", () => {
  const run = (production: boolean, path = "/api/v1/health") => {
    const headers: Record<string, string> = {};
    let called = false;
    securityHeaders(production)({ path } as Request, { setHeader: (k: string, v: string) => (headers[k.toLowerCase()] = v) } as unknown as Response, (() => (called = true)) as NextFunction);
    assert.ok(called, "segue para o resto do pedido");
    return headers;
  };
  const prod = run(true);
  assert.equal(prod["x-content-type-options"], "nosniff");
  assert.equal(prod["x-frame-options"], "DENY");
  assert.equal(prod["referrer-policy"], "no-referrer");
  assert.match(prod["content-security-policy"]!, /default-src 'none'.*frame-ancestors 'none'.*sandbox/);
  assert.match(prod["strict-transport-security"]!, /max-age=31536000/);

  assert.equal(run(false)["strict-transport-security"], undefined, "em desenvolvimento (HTTP) não há HSTS");
  assert.equal(run(false, "/api/docs")["content-security-policy"], undefined, "a documentação (só em desenvolvimento) usa scripts");
});
