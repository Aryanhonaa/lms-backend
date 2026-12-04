import { Router } from "express";
import { z } from "zod";
import { salesExecutiveService } from "../services/sales-executive.service";
import { requireAuth } from "../middleware/require-auth";
import { requireRole } from "../middleware/require-role";
import { validateBody } from "../middleware/validate-body";
import { asyncHandler } from "../utils/async-handler";
import { sendSuccess } from "../utils/api-response";
import { routeParam } from "../utils/route-param";
import type { Request, Response } from "express";

const createBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(8).max(128),
  courseIds: z.array(z.string().uuid()).max(20).optional(),
  notes: z.string().max(2000).optional(),
});

const updateBody = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  email: z.string().trim().toLowerCase().pipe(z.email()).optional(),
  password: z.string().min(8).max(128).optional(),
  isActive: z.boolean().optional(),
});

const requestBody = z.object({
  salesExecutiveId: z.string().uuid(),
  courseIds: z.array(z.string().uuid()).min(1).max(20),
  notes: z.string().max(2000).optional(),
});

const rejectBody = z.object({
  reviewNotes: z.string().trim().min(1).max(2000),
});

const approveBody = z.object({
  trainerIds: z.array(z.string().uuid()).min(1).max(40),
  reviewNotes: z.string().max(2000).optional(),
});

const trainersBody = z.object({
  trainerIds: z.array(z.string().uuid()).min(1).max(40),
});

export function mountSalesExecutiveRoutes(teamLeadRouter: Router, adminRouter: Router) {
  teamLeadRouter.get("/sales-executives", asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await salesExecutiveService.listForLead(req.user!, {
      q: typeof req.query.q === "string" ? req.query.q : undefined,
      status: typeof req.query.status === "string" ? req.query.status : undefined,
      source: typeof req.query.source === "string" ? req.query.source : undefined,
    }));
  }));

  teamLeadRouter.post("/sales-executives", validateBody(createBody), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await salesExecutiveService.create(req.user!, req.body), 201);
  }));

  teamLeadRouter.patch("/sales-executives/:salesExecutiveId", validateBody(updateBody), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await salesExecutiveService.update(req.user!, routeParam(req, "salesExecutiveId"), req.body));
  }));

  teamLeadRouter.get("/sales-executives/:salesExecutiveId/journey", asyncHandler(async (req: Request, res: Response) => {
    const batchId = typeof req.query.batchId === "string" ? req.query.batchId : undefined;
    sendSuccess(res, await salesExecutiveService.journey(req.user!, routeParam(req, "salesExecutiveId"), batchId));
  }));

  teamLeadRouter.get("/course-catalog", asyncHandler(async (req: Request, res: Response) => {
    const salesExecutiveId = typeof req.query.salesExecutiveId === "string" ? req.query.salesExecutiveId : undefined;
    sendSuccess(res, await salesExecutiveService.catalog(req.user!, salesExecutiveId));
  }));

  teamLeadRouter.post("/course-requests", validateBody(requestBody), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await salesExecutiveService.requestCourses(req.user!, req.body), 201);
  }));

  const review = Router();
  review.use(requireAuth, requireRole("SUPER_ADMIN"));
  review.get("/course-requests/pending-count", asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await salesExecutiveService.pendingCount(req.user!));
  }));
  review.get("/course-requests", asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await salesExecutiveService.listRequests(req.user!, typeof req.query.status === "string" ? req.query.status : undefined));
  }));
  review.post(
    "/course-requests/:requestId/approve",
    validateBody(approveBody),
    asyncHandler(async (req: Request, res: Response) => {
      sendSuccess(res, await salesExecutiveService.approve(req.user!, routeParam(req, "requestId"), req.body));
    }),
  );
  review.post("/course-requests/:requestId/reject", validateBody(rejectBody), asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await salesExecutiveService.reject(req.user!, routeParam(req, "requestId"), req.body.reviewNotes));
  }));
  review.put(
    "/direct-enrollments/:enrollmentId/trainers",
    validateBody(trainersBody),
    asyncHandler(async (req: Request, res: Response) => {
      sendSuccess(
        res,
        await salesExecutiveService.updateEnrollmentTrainers(req.user!, routeParam(req, "enrollmentId"), req.body.trainerIds),
      );
    }),
  );
  adminRouter.use(review);
}
