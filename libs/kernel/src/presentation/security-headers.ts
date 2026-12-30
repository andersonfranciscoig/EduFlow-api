import type { NextFunction, Request, Response } from "express";

/**
 * Cabeçalhos de segurança de TODAS as respostas das APIs (sem dependências novas).
 *
 * As APIs só devolvem JSON e ficheiros: nada deve ser interpretado como página, embutido noutro site
 * nem "adivinhado" pelo browser. Um ficheiro malicioso servido por engano não executa nada (CSP
 * "sandbox" e sem scripts). A documentação (/api/docs, só fora de produção) fica de fora porque usa
 * scripts próprios.
 */
export function securityHeaders(production: boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
    res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
    if (!req.path.startsWith("/api/docs")) res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox");
    // só em produção (HTTPS): o browser passa a recusar HTTP durante 1 ano
    if (production) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  };
}
