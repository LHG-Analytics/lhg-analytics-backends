-- Só ACRESCENTA: "sessões revogadas a partir de", por pessoa. Os guards do
-- authentication e do lhg-api recusam o access_token (JWT sem estado) emitido
-- antes deste instante (logout no HUB pelo back-channel, refresh reusado).
ALTER TABLE "User" ADD COLUMN "sessoesRevogadasEm" TIMESTAMP(3);

CREATE INDEX "User_sessoesRevogadasEm_idx" ON "User"("sessoesRevogadasEm");
