import { Router } from "express";
import { z } from "zod";
import { handoverService } from "../services/handover.service";
import { teamLeadService } from "../services/team-lead.service";
import { announcementService } from "../services/announcement.service";
import { fileController } from "../controllers/file.controller";
import { requireAuth } from "../middleware/require-auth";
import { requireRole } from "../middleware/require-role";
import { validateBody } from "../middleware/validate-body";
import { asyncHandler } from "../utils/async-handler";
import { sendSuccess } from "../utils/api-response";
import { routeParam } from "../utils/route-param";
import { TeamLeadFeedbackStatus } from "../generated/prisma";
import type { Request, Response } from "express";

const handoverBody = z.object({
  traineeIds: z.array(z.string().uuid()).min(1),
  batchId: z.string().uuid(),
  teamLeadId: z.string().uuid(),
  notes: z.string().max(2000).optional(),
  overrideReason: z.string().max(2000).optional(),
});

const feedbackBody = z.object({
  comment: z.string().trim().min(1).max(4000),
  rating: z.number().int().min(1).max(5).nullable().optional(),
  lessonId: z.string().uuid().nullable().optional(),
  quizId: z.string().uuid().nullable().optional(),
});

const feedbackUpdateBody = z.object({
  status: z.enum(["NEW", "ACKNOWLEDGED", "RESOLVED"]).optional(),
  reply: z.string().max(4000).optional(),
});

export const teamLeadRouter = Router();
teamLeadRouter.use(requireAuth, requireRole("TEAM_LEAD"));

teamLeadRouter.get("/trainees", asyncHandler(async (req: Request, res: Response) => {
  const page = Number(req.query.page ?? 1);
  const pageSize = Number(req.query.pageSize ?? 20);
  sendSuccess(res, await teamLeadService.listTrainees(req.user!, {
    q: typeof req.query.q === "string" ? req.query.q : undefined,
    batchId: typeof req.query.batchId === "string" ? req.query.batchId : undefined,
    page: Number.isFinite(page) ? page : 1,
    pageSize: Number.isFinite(pageSize) ? pageSize : 20,
  }));
}));

teamLeadRouter.get("/trainees/:traineeId", asyncHandler(async (req: Request, res: Response) => {
  const batchId = typeof req.query.batchId === "string" ? req.query.batchId : undefined;
  sendSuccess(res, await teamLeadService.journey(req.user!, routeParam(req, "traineeId"), batchId));
}));

teamLeadRouter.get("/courses", asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await teamLeadService.listCourses(req.user!));
}));

teamLeadRouter.get("/courses/:courseId", asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await teamLeadService.getCourse(req.user!, routeParam(req, "courseId")));
}));

teamLeadRouter.post("/courses/:courseId/feedback", validateBody(feedbackBody), asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await teamLeadService.addFeedback(req.user!, routeParam(req, "courseId"), req.body), 201);
}));

teamLeadRouter.get("/feedback", asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await teamLeadService.myFeedback(req.user!));
}));

teamLeadRouter.get("/items/:itemType/:itemId/file", asyncHandler(fileController.teamLeadItemAccess));
teamLeadRouter.get("/items/:itemType/:itemId/file/stream", asyncHandler(fileController.streamItem));
teamLeadRouter.get("/attachments/:attachmentId/file", asyncHandler(fileController.attachmentAccess));
teamLeadRouter.get("/attachments/:attachmentId/file/stream", asyncHandler(fileController.streamAttachment));

teamLeadRouter.get("/notifications", asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, await announcementService.inbox(req.user!));
}));

teamLeadRouter.post("/notifications/read", asyncHandler(async (req: Request, res: Response) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((id: unknown) => typeof id === "string") : undefined;
  sendSuccess(res, await announcementService.markRead(req.user!, ids));
}));

export function mountHandoverRoutes(adminRouter: Router) {
  adminRouter.get("/team-leads", asyncHandler(async (req: Request, res: Response) => {
    if (!req.user) return;
    sendSuccess(res, await handoverService.listTeamLeads());
  }));
  adminRouter.get("/trainees/:userId/handovers", asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await handoverService.history(routeParam(req, "userId")));
  }));
  adminRouter.post("/handovers", validateBody(handoverBody), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await handoverService.handOver(req.user!, req.body), 201);
  }));
  adminRouter.post("/handovers/:handoverId/reassign", validateBody(z.object({
    teamLeadId: z.string().uuid(),
    notes: z.string().max(2000).optional(),
  })), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await handoverService.reassign(req.user!, routeParam(req, "handoverId"), req.body.teamLeadId, req.body.notes));
  }));
  adminRouter.post("/handovers/:handoverId/revoke", validateBody(z.object({
    reason: z.string().max(2000).optional(),
  })), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await handoverService.revoke(req.user!, routeParam(req, "handoverId"), req.body.reason));
  }));
  adminRouter.get("/team-lead-feedback", asyncHandler(async (req: Request, res: Response) => {
    const status = typeof req.query.status === "string" && req.query.status in TeamLeadFeedbackStatus
      ? TeamLeadFeedbackStatus[req.query.status as keyof typeof TeamLeadFeedbackStatus]
      : undefined;
    sendSuccess(res, await teamLeadService.listFeedbackForAdmin(req.user!, status));
  }));
  adminRouter.patch("/team-lead-feedback/:feedbackId", validateBody(feedbackUpdateBody), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await teamLeadService.updateFeedback(req.user!, routeParam(req, "feedbackId"), req.body));
  }));
}

export function mountTrainerFeedbackRoutes(trainerRouter: Router) {
  trainerRouter.get("/programs/:programId/team-lead-feedback", asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await teamLeadService.listFeedbackForTrainer(req.user!, routeParam(req, "programId")));
  }));
  trainerRouter.patch("/team-lead-feedback/:feedbackId", validateBody(feedbackUpdateBody), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await teamLeadService.updateFeedback(req.user!, routeParam(req, "feedbackId"), req.body));
  }));
}
