import { Logger } from "@nestjs/common";

/**
 * Os emails da consola (EMAIL_PROVIDER=console) ficam aqui, para o teste ler os códigos enviados.
 * O registo dos harnesses só mostra erros: o email não aparece no ecrã, só nesta lista.
 */
export function captureMail() {
  const sent: string[] = [];
  const original = Logger.prototype.log;
  Logger.prototype.log = function (this: Logger, message: unknown, ...rest: unknown[]) {
    if (typeof message === "string" && message.includes("── email para ")) sent.push(message);
    return original.call(this, message, ...(rest as []));
  };
  return {
    sent,
    /** o último código de 6 dígitos enviado para este email */
    codeFor(email: string) {
      const m = [...sent].reverse().find((s) => s.includes(`── email para ${email} ──`));
      // os códigos vão separados ("482 913") ou juntos
      const hit = m?.match(/\b(\d{3}) ?(\d{3})\b/);
      return hit ? `${hit[1]}${hit[2]}` : null;
    },
    restore: () => {
      Logger.prototype.log = original;
    },
  };
}
