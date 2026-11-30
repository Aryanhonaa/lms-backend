import type { Request, Response } from "express";
import { swotService } from "../services/swot.service";
import { sendSuccess } from "../utils/api-response";
import { routeParam } from "../utils/route-param";

function queryString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export const swotController = {
  async trainerView(req: Request, res: Response) {
    sendSuccess(
      res,
      await swotService.trainerView(req.user!, routeParam(req, "traineeId"), queryString(req.query.batchId)),
    );
  },

  async create(req: Request, res: Response) {
    sendSuccess(res, await swotService.createVersion(req.user!, routeParam(req, "traineeId"), req.body), 201);
  },

  async batchStatus(req: Request, res: Response) {
    sendSuccess(res, await swotService.batchStatus(req.user!, routeParam(req, "batchId")));
  },

  async suggest(req: Request, res: Response) {
    const batchId = queryString(req.query.batchId);
    if (!batchId) {
      sendSuccess(res, { strengths: "", weaknesses: "", opportunities: "", threats: "", notes: "" });
      return;
    }
    sendSuccess(res, await swotService.suggest(req.user!, routeParam(req, "traineeId"), batchId));
  },

  async adminView(req: Request, res: Response) {
    sendSuccess(res, await swotService.adminView(routeParam(req, "userId")));
  },

  async traineeShared(req: Request, res: Response) {
    sendSuccess(res, await swotService.traineeShared(req.user!));
  },
};
