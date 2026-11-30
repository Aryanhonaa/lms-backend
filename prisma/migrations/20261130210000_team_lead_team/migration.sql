ALTER TABLE "Team" ADD COLUMN "teamLeadId" UUID;

CREATE UNIQUE INDEX "Team_teamLeadId_key" ON "Team"("teamLeadId");

ALTER TABLE "Team" ADD CONSTRAINT "Team_teamLeadId_fkey" FOREIGN KEY ("teamLeadId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
