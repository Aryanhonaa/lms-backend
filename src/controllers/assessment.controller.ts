import type { Request, Response } from "express";
import { assessmentService } from "../services/assessment.service";
import { sendSuccess } from "../utils/api-response";
import { routeParam } from "../utils/route-param";

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  return typeof value === "string" ? value : undefined;
}

export const assessmentController = {
  async listForTrainee(req: Request, res: Response) {
    sendSuccess(res, await assessmentService.listForTrainee(req.user!));
  },

  async getForTrainee(req: Request, res: Response) {
    sendSuccess(res, await assessmentService.getForTrainee(req.user!, routeParam(req, "id"), queryString(req, "batchId")));
  },

  async startAttempt(req: Request, res: Response) {
    const batchId =
      typeof req.body?.batchId === "string" ? req.body.batchId : queryString(req, "batchId");
    const result = await assessmentService.startAttempt(req.user!, routeParam(req, "id"), batchId);
    sendSuccess(res, { attempt: result.attempt }, result.created ? 201 : 200);
  },

  async getAttempt(req: Request, res: Response) {
    sendSuccess(res, await assessmentService.getAttempt(req.user!, routeParam(req, "id")));
  },

  async submitAttempt(req: Request, res: Response) {
    sendSuccess(res, await assessmentService.submitAttempt(req.user!, routeParam(req, "id"), req.body.answers));
  },

  async listForTrainer(req: Request, res: Response) {
    sendSuccess(
      res,
      await assessmentService.listForTrainer(req.user!, queryString(req, "programId"), queryString(req, "batchId")),
    );
  },

  async getForTrainer(req: Request, res: Response) {
    sendSuccess(
      res,
      await assessmentService.getForTrainer(
        req.user!,
        routeParam(req, "id"),
        queryString(req, "programId"),
        queryString(req, "batchId"),
      ),
    );
  },

  async gradingQueue(req: Request, res: Response) {
    sendSuccess(
      res,
      await assessmentService.gradingQueue(
        req.user!,
        queryString(req, "programId"),
        queryString(req, "view"),
        queryString(req, "batchId"),
      ),
    );
  },

  async gradingCount(req: Request, res: Response) {
    sendSuccess(res, await assessmentService.gradingCount(req.user!));
  },

  async gradeAttempt(req: Request, res: Response) {
    sendSuccess(res, await assessmentService.gradeAttempt(req.user!, routeParam(req, "id"), req.body.grades));
  },

  async setAnswerVisibility(req: Request, res: Response) {
    sendSuccess(
      res,
      await assessmentService.setAnswerVisibility(req.user!, routeParam(req, "id"), {
        batchId: req.body.batchId,
        answersVisible: req.body.answersVisible,
      }),
    );
  },
};
