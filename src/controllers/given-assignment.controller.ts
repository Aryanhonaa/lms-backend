import type { Request, Response } from "express";
import { givenAssignmentService } from "../services/given-assignment.service";
import { sendSuccess } from "../utils/api-response";
import { routeParam } from "../utils/route-param";

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  return typeof value === "string" ? value : undefined;
}

export const givenAssignmentController = {
  async create(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.create(req.user!, req.body), 201);
  },

  async roster(req: Request, res: Response) {
    const batchId = queryString(req, "batchId");
    if (!batchId) {
      sendSuccess(res, { trainees: [] });
      return;
    }
    sendSuccess(res, await givenAssignmentService.roster(req.user!, batchId));
  },

  async listForTrainer(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.listForTrainer(req.user!, queryString(req, "batchId"), queryString(req, "status")));
  },

  async reviewQueue(req: Request, res: Response) {
    const status = queryString(req, "status") === "GRADED" ? "GRADED" : "SUBMITTED";
    sendSuccess(res, await givenAssignmentService.reviewQueue(req.user!, status));
  },

  async getForTrainer(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.getForTrainer(req.user!, routeParam(req, "id")));
  },

  async update(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.update(req.user!, routeParam(req, "id"), req.body));
  },

  async remove(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.remove(req.user!, routeParam(req, "id")));
  },

  async grade(req: Request, res: Response) {
    sendSuccess(
      res,
      await givenAssignmentService.grade(req.user!, routeParam(req, "id"), routeParam(req, "submissionId"), req.body),
    );
  },

  async listForTrainee(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.listForTrainee(req.user!));
  },

  async getForTrainee(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.getForTrainee(req.user!, routeParam(req, "id")));
  },

  async submit(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.submit(req.user!, routeParam(req, "id"), req.body));
  },
};
