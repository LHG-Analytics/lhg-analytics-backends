-- Só ACRESCENTA (colunas nulas, sem default): perfil por sistema gerido pelo HUB.
-- SystemAccess.config: perfil do acesso (hoje só o NPS: {"papel","unidade"}).
-- Invitation.systemConfig: o mesmo, dado no convite e aplicado no aceite.
ALTER TABLE "SystemAccess" ADD COLUMN "config" JSONB;
ALTER TABLE "Invitation" ADD COLUMN "systemConfig" JSONB;
