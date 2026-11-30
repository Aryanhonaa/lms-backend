import { adminRouter, traineeRouter, trainerRouter } from "../../routes/rbac.routes";
import { teamLeadRouter } from "../../routes/team-lead.routes";

export const adminModule = { router: adminRouter };
export const trainerModule = { router: trainerRouter };
export const traineeModule = { router: traineeRouter };
export const teamLeadModule = { router: teamLeadRouter };
