import type { Request, Response } from "express";
import { givenAssignmentService } from "../services/given-assignment.service";
import { ApiError } from "../utils/api-error";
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
    sendSuccess(
      res,
      await givenAssignmentService.roster(req.user!, {
        batchId: queryString(req, "batchId"),
        scope: queryString(req, "scope"),
        programId: queryString(req, "programId"),
      }),
    );
  },

  async listForTrainer(req: Request, res: Response) {
    sendSuccess(res, await givenAssignmentService.listForTrainer(req.user!, queryString(req, "batchId"), queryString(req, "status")));
  },

  async reviewQueue(req: Request, res: Response) {
    const status = queryString(req, "status") === "GRADED" ? "GRADED" : "SUBMITTED";
    sendSuccess(res, await givenAssignmentService.reviewQueue(req.user!, status));
  },

  async pendingCount(req: Request, res: Response) {
    sendSuccess(res, { pending: await givenAssignmentService.pendingCount(req.user!.id) });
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

  async uploadFile(req: Request, res: Response) {
    if (!req.file) {
      throw ApiError.badRequest("Choose a file to upload.");
    }
    sendSuccess(res, await givenAssignmentService.uploadFile(req.user!, routeParam(req, "id"), req.file), 201);
  },

  async openFile(req: Request, res: Response) {
    const fileRef = typeof req.query.ref === "string" ? req.query.ref : "";
    if (!fileRef) {
      throw ApiError.badRequest("Missing file reference.");
    }
    const file = await givenAssignmentService.openFile(req.user!, routeParam(req, "id"), fileRef);
    if (file.strategy === "signed") {
      res.redirect(file.url);
      return;
    }
    res.setHeader("Content-Type", file.mimeType);
    res.setHeader("Content-Disposition", `inline; filename="${file.fileName.replace(/"/g, "")}"`);
    res.setHeader("Cache-Control", "private, max-age=0, no-store");
    res.send(file.buffer);
  },
};
