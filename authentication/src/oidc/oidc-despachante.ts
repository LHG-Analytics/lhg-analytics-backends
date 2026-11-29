/**
 * Dispara a passada do Outbox AGORA (no Sair, troca de senha, inativação e
 * retirada de flag), sem esperar o intervalo de 30 s, que fica só para as
 * novas tentativas. Nunca roda duas passadas ao mesmo tempo: um pedido que
 * chega durante uma passada agenda UMA passada a mais, logo em seguida (o
 * aviso recém-gravado não fica para trás). Erros vão para `aoFalhar`, nunca
 * para quem pediu o envio (o logout em si já terminou).
 */
export function criarDespachante(
  rodar: () => Promise<unknown>,
  aoFalhar: (e: unknown) => void,
): () => void {
  let rodando = false;
  let deNovo = false;
  const passada = (): void => {
    if (rodando) {
      deNovo = true;
      return;
    }
    rodando = true;
    deNovo = false;
    Promise.resolve()
      .then(rodar)
      .catch(aoFalhar)
      .finally(() => {
        rodando = false;
        if (deNovo) passada();
      });
  };
  return passada;
}
